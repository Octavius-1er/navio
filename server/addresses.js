// Which addresses and hostnames the relay may reach.
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

const blocked4 = new BlockList();
for (const range of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
  "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
  "168.63.129.16/32", // Azure's metadata and DNS service sits on a public-looking address
]) {
  const [net, bits] = range.split("/");
  blocked4.addSubnet(net, Number(bits), "ipv4");
}

// IPv6 is an allow list: only global unicast. That leaves out ::/96, ::ffff:0:0/96,
// 64:ff9b::/96, 64:ff9b:1::/48, fc00::/7, fe80::/10, fec0::/10 and ff00::/8 at once.
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const blocked6 = new BlockList();
blocked6.addSubnet("2001::", 23, "ipv6"); // IETF special use, Teredo included
blocked6.addSubnet("2001:db8::", 32, "ipv6"); // documentation
blocked6.addSubnet("2002::", 16, "ipv6"); // 6to4
blocked6.addSubnet("3fff::", 20, "ipv6"); // documentation

// The machine's own addresses, which can be public: the relay must not call itself.
for (const { address, family } of Object.values(networkInterfaces()).flat()) {
  if (family === "IPv4") blocked4.addAddress(address, "ipv4");
  else blocked6.addAddress(address.replace(/%.*$/, ""), "ipv6");
}

export function isPublicAddress(address) {
  if (typeof address !== "string" || address.includes("%")) return false;
  switch (isIP(address)) {
    case 4: return !blocked4.check(address, "ipv4");
    case 6: return global6.check(address, "ipv6") && !blocked6.check(address, "ipv6");
    default: return false;
  }
}

export const normalizeHostname = (hostname) => hostname.trim().toLowerCase().replace(/\.$/, "");

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_SUFFIXES = ["localhost", "local", "internal", "intranet", "lan", "home", "corp", "home.arpa"];

const isWithin = (hostname, parent) => hostname === parent || hostname.endsWith(`.${parent}`);

/**
 * True for a public DNS name. IP addresses are refused in every spelling
 * (a name whose last label is a number, like 0x7f.1, is an IPv4 address).
 */
export function isAllowedHostname(hostname, blockedHosts = []) {
  if (hostname.length === 0 || hostname.length > 253 || isIP(hostname)) return false;
  const labels = hostname.split(".");
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return false;
  if (/^(\d+|0x[0-9a-f]*)$/.test(labels.at(-1))) return false;
  return ![...LOCAL_SUFFIXES, ...blockedHosts].some((parent) => isWithin(hostname, parent));
}
