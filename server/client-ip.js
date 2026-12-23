// Finds the client's address. The only place that reads X-Forwarded-For.
import { isIP } from "node:net";

/** Plain address: no brackets, port, zone or IPv4-mapped prefix. Null if it is not one. */
export function cleanAddress(raw) {
  let value = (raw ?? "").trim();
  const bracketed = /^\[([^\]]+)\](:\d+)?$/.exec(value);
  if (bracketed) value = bracketed[1];
  else if (/^[\d.]+:\d+$/.test(value)) value = value.slice(0, value.indexOf(":"));
  value = value.replace(/%.*$/, "").toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mapped) value = mapped[1];
  return isIP(value) ? value : null;
}

/**
 * With N trusted proxies the client is the Nth entry from the right: each proxy
 * appends the address it saw, and anything further left was sent by the client.
 */
export function clientAddress(req, trustedHops) {
  const direct = cleanAddress(req.socket.remoteAddress);
  if (trustedHops === 0) return direct;
  const entries = (req.headers["x-forwarded-for"] ?? "").split(",");
  return cleanAddress(entries[entries.length - trustedHops]) ?? direct;
}

/** Key for limits and tokens: the IPv4 address, or the /64 of an IPv6 address. */
export function addressKey(address) {
  if (!address) return "unknown";
  if (isIP(address) !== 6) return address;
  // The URL parser writes every IPv6 address in one canonical form.
  const [head, tail] = new URL(`http://[${address}]/`).hostname.slice(1, -1).split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return `${groups.slice(0, 4).join(":")}::/64`;
}

export const clientKey = (req, trustedHops) => addressKey(clientAddress(req, trustedHops));
