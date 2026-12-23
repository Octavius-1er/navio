// Safe mode: search engines publish hostnames that serve the same site with adult results locked out.
// The relay connects to those instead. TLS still ends in the visitor's browser, under the original name.
// Google: support.google.com/websearch/answer/186669 - YouTube: support.google.com/a/answer/6214622
// DuckDuckGo: duckduckgo.com/duckduckgo-help-pages/features/safe-search - Bing: www.bing.com -> strict.bing.com
const GOOGLE = /^www\.google\.(?:com|cat|[a-z]{2}|com?\.[a-z]{2})$/;
const HOSTS = new Map([
  ...["duckduckgo.com", "html.duckduckgo.com", "lite.duckduckgo.com", "noai.duckduckgo.com", "start.duckduckgo.com"]
    .map((host) => [host, "safe.duckduckgo.com"]),
  ["www.bing.com", "strict.bing.com"],
  ["search.brave.com", "forcesafe.search.brave.com"],
  ...["www.youtube.com", "m.youtube.com", "youtubei.googleapis.com", "youtube.googleapis.com", "www.youtube-nocookie.com"]
    .map((host) => [host, "restrictmoderate.youtube.com"]),
]);

/** The host to connect to for `hostname` (already normalized) in safe mode. */
export const safeHost = (hostname) => HOSTS.get(hostname) ?? (GOOGLE.test(hostname) ? "forcesafesearch.google.com" : hostname);
