// Reads and validates the environment. Nothing else in the server touches process.env.
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const MB = 1024 * 1024;
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const text = (env, name) => (env[name] ?? "").trim();

function integer(env, name, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw = text(env, name);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max}`);
  }
  return value;
}

/** Accepts "https://host[:port]" or a bare hostname (https is then assumed). */
export function parseOrigin(name, raw) {
  if (!raw) return null;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new Error(`${name} is not a valid origin`);
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`${name} must be an origin, like https://navio.example`);
  }
  return url.origin;
}

function parseSourceUrl(raw) {
  if (!raw) return "";
  if (!/^https?:$/.test(URL.canParse(raw) ? new URL(raw).protocol : "")) {
    throw new Error("SOURCE_URL must be an http(s) URL");
  }
  return raw;
}

/**
 * An origin left out is null here: it is then the local default, which depends
 * on the port really opened, so startServers() fills it in after listening.
 */
export function loadConfig(env = process.env) {
  const role = text(env, "ROLE") || "both";
  if (!["both", "app", "content"].includes(role)) throw new Error("ROLE must be both, app or content");

  let appOrigin = parseOrigin("APP_ORIGIN", text(env, "APP_ORIGIN"));
  let contentOrigin = parseOrigin("CONTENT_ORIGIN", text(env, "CONTENT_ORIGIN"));
  const renderHost = parseOrigin("RENDER_EXTERNAL_HOSTNAME", text(env, "RENDER_EXTERNAL_HOSTNAME"));
  if (role === "app") {
    appOrigin ??= renderHost;
    if (!contentOrigin) throw new Error("ROLE=app needs CONTENT_ORIGIN");
  }
  if (role === "content") {
    contentOrigin ??= renderHost;
    if (!appOrigin) throw new Error("ROLE=content needs APP_ORIGIN");
  }
  if (appOrigin && appOrigin === contentOrigin) {
    throw new Error("APP_ORIGIN and CONTENT_ORIGIN must differ: the vault is only safe on its own origin");
  }

  const secret = text(env, "TOKEN_SECRET");
  if (secret && secret.length < 16) throw new Error("TOKEN_SECRET must have at least 16 characters");

  // Optional: without it anyone may use the relay. Changing it also voids the tokens already given.
  const accessCode = text(env, "ACCESS_CODE").normalize("NFC");
  if (accessCode && (accessCode.length < 8 || accessCode.length > 100)) throw new Error("ACCESS_CODE must have 8 to 100 characters");
  const signing = secret || randomBytes(32).toString("base64");

  const local = [appOrigin, contentOrigin].every(
    (origin) => !origin || ["localhost", "127.0.0.1"].includes(new URL(origin).hostname),
  );

  return {
    version,
    role,
    host: text(env, "HOST") || (local ? "127.0.0.1" : "0.0.0.0"),
    port: integer(env, "PORT", 3000, 0, 65535),
    contentPort: integer(env, "CONTENT_PORT", 3001, 0, 65535),
    appOrigin,
    contentOrigin,
    accessCode,
    tokenSecret: accessCode ? createHmac("sha256", signing).update(accessCode).digest("base64") : signing,
    trustProxyHops: integer(env, "TRUST_PROXY_HOPS", 0, 0, 10),
    blockedHosts: text(env, "BLOCKED_HOSTS").split(/[\s,]+/).filter(Boolean),
    relayEnabled: !/^(false|0|no|off)$/i.test(text(env, "RELAY_ENABLED")),
    abuseContact: text(env, "ABUSE_CONTACT"),
    sourceUrl: parseSourceUrl(text(env, "SOURCE_URL")),
    limits: {
      tokensPerMinute: integer(env, "RELAY_TOKENS_PER_MINUTE", 20, 1),
      connectionsPerIp: integer(env, "RELAY_CONNECTIONS_PER_IP", 10, 1),
      connectionsTotal: integer(env, "RELAY_CONNECTIONS_TOTAL", 200, 1),
      streamsPerConnection: integer(env, "RELAY_STREAMS_PER_CONNECTION", 100, 1),
      streamsPerMinute: integer(env, "RELAY_STREAMS_PER_MINUTE", 1200, 1),
      bytesPerIpPerDay: integer(env, "RELAY_MB_PER_IP_PER_DAY", 10_000, 1, 1e9) * MB,
      bytesTotalPerDay: integer(env, "RELAY_MB_TOTAL_PER_DAY", 100_000, 1, 1e9) * MB,
      trackedIps: integer(env, "RELAY_TRACKED_IPS", 10_000, 100),
    },
  };
}
