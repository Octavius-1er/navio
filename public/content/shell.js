// Entry point of the content origin: starts Scramjet, then obeys the app. See ARCHITECTURE.md.
import { followClear, requestClear, resumeClear } from "./shell/clear.js";
import { connectApp } from "./shell/protocol.js";
import { Relay } from "./shell/relay.js";
import { Tabs } from "./shell/tabs.js";
import { ShellError } from "./shell/util.js";
import { followWorker, startWorker } from "./shell/worker.js";

function notice(text) {
  const element = document.getElementById("notice");
  element.textContent = text;
  element.hidden = false;
}

/** Scramjet passes response bodies between threads as streams. Safari 26 and older cannot. */
function assertSupported() {
  const missing = !("serviceWorker" in navigator) || !globalThis.indexedDB || !globalThis.WebAssembly;
  let streams = true;
  try {
    const stream = new ReadableStream(), { port1 } = new MessageChannel();
    port1.postMessage(stream, [stream]);
    port1.close();
  } catch { streams = false; }
  if (missing || !streams) {
    throw new ShellError("unsupported", "Ce navigateur ne permet pas d’utiliser Navio. Essayez une version récente de Chrome, Edge ou Firefox.");
  }
}

async function readAppOrigin() {
  const response = await fetch("/config.json", { cache: "no-store" });
  const { appOrigin } = await response.json();
  const url = new URL(appOrigin);
  if (!/^https?:$/.test(url.protocol) || url.origin === location.origin) throw new Error("bad appOrigin");
  return url.origin;
}

async function start(post, commands) {
  assertSupported();
  await resumeClear(post);
  if (!globalThis.$scramjetController || !globalThis.LibcurlTransport) throw new ShellError("unknown", "Navio n’a pas pu se charger. Rechargez la page.");

  let controller = null;
  const relay = new Relay({
    onTransport: (transport) => controller?.setTransport(transport),
    onQuota: (message) => { if (controller) post("fatal", { code: "relay", message }); },
  });
  const [serviceworker] = await Promise.all([
    startWorker(),
    relay.start().catch((cause) => { throw new ShellError("relay", cause.message, cause); }),
  ]);
  controller = new $scramjetController.Controller({ serviceworker, transport: relay.transport });
  followWorker(controller);
  await controller.wait();

  const tabs = new Tabs({ controller, post, appOrigin: commands.appOrigin, retry: () => relay.retry() });
  followClear(tabs);
  commands.run = (message) => {
    if (message.type === "data:clear") void requestClear(tabs);
    else if (message.type === "settings") relay.setSafe(message.safe);
    else tabs.handle(message);
  };
  post("ready");
  for (const message of commands.early.splice(0)) commands.run(message);
}

if (parent === window) {
  notice("Cette page fait partie de Navio et ne s’ouvre pas seule.");
} else {
  let post = null;
  try {
    const appOrigin = await readAppOrigin();
    const commands = { appOrigin, early: [], run: null };
    post = connectApp({
      target: parent,
      appOrigin,
      onMessage: (message) => { if (commands.run) commands.run(message); else commands.early.push(message); },
    });
    await start(post, commands);
  } catch (error) {
    console.error("Navio:", error, error?.cause ?? "");
    const known = error instanceof ShellError;
    const message = known ? error.message : "Navio n’a pas pu démarrer. Rechargez la page.";
    notice(message);
    post?.("fatal", { code: known ? error.code : "unknown", message });
  }
}
