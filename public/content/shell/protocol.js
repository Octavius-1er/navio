// Messages with the app: ARCHITECTURE.md, "postMessage protocol (v1)".
import { webUrl } from "./util.js";

const tabId = (v) => typeof v === "string" && v.length > 0 && v.length <= 100;
const url = (v) => webUrl(v) !== null;
const INCOMING = {
  "tab:create": { tabId, url: (v) => v === undefined || v === null || url(v) },
  "tab:navigate": { tabId, url },
  "tab:select": { tabId }, "tab:close": { tabId },
  "tab:back": { tabId }, "tab:forward": { tabId }, "tab:reload": { tabId }, "tab:stop": { tabId }, "tab:pause": { tabId },
  "data:clear": {},
  settings: { safe: (v) => typeof v === "boolean" },
  access: { code: (v) => typeof v === "string" && v.length > 0 && v.length <= 100 },
};

export function validIncoming(data) {
  return typeof data === "object" && data !== null && data.navio === 1
    && typeof data.type === "string" && Object.hasOwn(INCOMING, data.type)
    && Object.entries(INCOMING[data.type]).every(([key, check]) => check(data[key]));
}

/** `target` is the window of the app. Only its messages, from its exact origin, reach `onMessage`. */
export function connectApp({ target, appOrigin, onMessage }) {
  addEventListener("message", (event) => {
    if (event.source !== target || event.origin !== appOrigin || !validIncoming(event.data)) return;
    onMessage(event.data);
  });
  return (type, data = {}) => target.postMessage({ ...data, navio: 1, type }, appOrigin);
}
