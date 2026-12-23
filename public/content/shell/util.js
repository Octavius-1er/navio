export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rejects with `error` when `promise` takes longer than `ms`. */
export function withTimeout(promise, ms, error) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(error), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** An error the app is told about with a `fatal` message. */
export class ShellError extends Error {
  constructor(code, message, cause) {
    super(message, { cause });
    this.code = code;
  }
}

/** Normalised http(s) URL, or null for anything else. */
export function webUrl(value, base) {
  if (typeof value !== "string" || value.length > 32_768) return null;
  try {
    const url = new URL(value, base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch { return null; }
}

/** The app refuses URLs over 8192 characters: drop the fragment, then the query, rather than say nothing. */
export function reportedUrl(href) {
  if (href.length <= 8192) return href;
  const url = new URL(href);
  url.hash = "";
  if (url.href.length > 8192) url.search = "";
  return url.href.length > 8192 ? `${url.origin}/` : url.href;
}
