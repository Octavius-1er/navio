// data:clear. Scramjet keeps its cookie database open, so the shell reloads first and deletes everything
// before anything else runs. Shells in other windows step aside in the meantime.
import { ShellError, sleep, withTimeout } from "./util.js";

const channel = new BroadcastChannel("navio-shell");
const CLEAR = "#clear", WAIT = "#wait";

function restart(hash) {
  history.replaceState(null, "", `${location.pathname}${hash}`);
  location.reload();
  return new Promise(() => {}); // nothing more runs in this document
}

export function requestClear(tabs) {
  tabs.closeAll();
  channel.postMessage("clear");
  return restart(CLEAR);
}

export function followClear(tabs) {
  channel.addEventListener("message", ({ data }) => {
    if (data !== "clear") return;
    tabs.closeAll();
    void restart(WAIT);
  });
}

function deleteDatabase(name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name); // when blocked, it goes on once the last connection closes
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function clearAll() {
  for (const registration of await navigator.serviceWorker.getRegistrations()) await registration.unregister();
  for (const name of await caches.keys()) await caches.delete(name);
  localStorage.clear();
  sessionStorage.clear();
  for (const cookie of document.cookie.split(";")) {
    const name = cookie.split("=")[0].trim();
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  }
  const databases = await indexedDB.databases();
  await Promise.all(databases.map(({ name }) => deleteDatabase(name)));
  const files = await navigator.storage?.getDirectory?.().catch(() => null);
  if (files) for await (const name of files.keys()) await files.removeEntry(name, { recursive: true });
}

/** Runs what the address asks for. Returns normally when the shell can start. */
export async function resumeClear(post) {
  if (location.hash === WAIT) {
    await new Promise((resolve) => {
      channel.addEventListener("message", ({ data }) => { if (data === "cleared") resolve(); });
      setTimeout(resolve, 12_000);
    });
    history.replaceState(null, "", location.pathname);
  }
  if (location.hash !== CLEAR) return;
  try {
    await withTimeout(clearAll(), 10_000, new Error("timeout"));
  } catch (cause) {
    history.replaceState(null, "", location.pathname);
    throw new ShellError("unknown", "Les données n’ont pas pu être toutes effacées. Fermez les autres onglets de Navio, puis recommencez.", cause);
  } finally { channel.postMessage("cleared"); }
  post("data:cleared");
  await sleep(50); // let the message leave
  await restart("");
}
