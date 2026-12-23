// Relay tokens: "<expiry>.<signature>", signed for one client address. No state.
import { createHmac, timingSafeEqual } from "node:crypto";

export const TOKEN_LIFETIME = 6 * 60 * 60 * 1000;

const sign = (secret, expiry, client) =>
  createHmac("sha256", secret).update(`navio-relay-v1|${expiry}|${client}`).digest("base64url");

export function createToken(secret, client, now = Date.now()) {
  const expiresAt = now + TOKEN_LIFETIME;
  const expiry = expiresAt.toString(36);
  return { token: `${expiry}.${sign(secret, expiry, client)}`, expiresAt };
}

export function verifyToken(secret, token, client, now = Date.now()) {
  const match = /^([0-9a-z]{1,11})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match || parseInt(match[1], 36) <= now) return false;
  return timingSafeEqual(Buffer.from(match[2]), Buffer.from(sign(secret, match[1], client)));
}
