// Registration of the service worker, and its updates.
import { ShellError, sleep, withTimeout } from "./util.js";

const REFUSED = "Le navigateur refuse le stockage dont Navio a besoin. Autorisez les cookies et données de site, ou quittez la navigation privée.";

function reached(worker, states) {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (states.includes(worker.state)) resolve();
      else if (worker.state === "redundant") reject(new Error("service worker replaced"));
    };
    worker.addEventListener("statechange", check);
    check();
  });
}

async function register() {
  const registration = await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
  // Take a new version now, before any page depends on the old one (see sw.js).
  await withTimeout(registration.update(), 4000, new Error("slow")).catch(() => {});
  const next = registration.installing ?? registration.waiting;
  if (next) {
    await reached(next, ["installed", "activating", "activated"]);
    next.postMessage({ navio: "activate" });
    await reached(next, ["activated"]);
  }
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) {
    registration.active.postMessage({ navio: "claim" });
    for (let i = 0; i < 50 && !navigator.serviceWorker.controller; i++) await sleep(50);
  }
  return navigator.serviceWorker.controller ?? registration.active;
}

export async function startWorker() {
  try {
    const worker = await withTimeout(register(), 20_000, new Error("timeout"));
    navigator.serviceWorker.startMessages();
    return worker;
  } catch (cause) { throw new ShellError("sw", REFUSED, cause); }
}

/** Another window may activate a new version later: move the controller to it, or every request would be lost. */
export function followWorker(controller) {
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    const next = navigator.serviceWorker.controller;
    if (!next || next === controller.serviceWorkerController) return;
    controller.serviceWorkerController = next;
    controller.setupMessagePort();
  });
}
