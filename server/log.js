// Logging without personal data: no destination, URL or client address ever gets here.
// Relay events are only counted, and the counts are written at most once a minute.
const counts = new Map();

export const log = (message) => console.log(message);
export const count = (event) => counts.set(event, (counts.get(event) ?? 0) + 1);

export function flushCounts() {
  if (counts.size === 0) return;
  log(`relay, last minute: ${[...counts].map(([event, n]) => `${event}=${n}`).join(" ")}`);
  counts.clear();
}

/** Error messages can hold hostnames and URLs, so only the type and the stack frames are kept. */
export function describeError(error) {
  if (!(error instanceof Error)) return "non-error value";
  const frames = (error.stack ?? "").split("\n").filter((line) => /^\s+at /.test(line)).slice(0, 5);
  return [`${error.name}${error.code ? ` ${error.code}` : ""}`, ...frames].join("\n");
}
