// Service worker of the content origin. It hands every proxied request to the shell that owns it.

// controller.sw.js calls skipWaiting() on install. An update that takes over in the middle of a session
// loses the requests in flight, so a new version waits until a shell asks for it at start-up.
const skipWaitingNow = self.skipWaiting.bind(self);
self.skipWaiting = () => Promise.resolve();

importScripts("/controller/controller.sw.js");

addEventListener("message", (e) => {
  if (e.data?.navio === "activate") e.waitUntil(skipWaitingNow());
  // A force-reloaded shell starts without a controller: take it back.
  if (e.data?.navio === "claim") e.waitUntil(clients.claim());
});

const LOST_PAGE = `<!doctype html><html lang="fr"><meta charset="utf-8"><title>Page détachée</title>
<body style="font:1rem/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem">
<h1 style="font-size:1.3rem">Cette page n’est plus reliée à Navio</h1><p>Fermez cet onglet et rouvrez la page depuis Navio.</p>`;

// A restarted worker has forgotten its shells. They reconnect within a moment, so wait for them.
async function routeWhenReady(e) {
  for (let i = 0; i < 100; i++) {
    if ($scramjetController.shouldRoute(e)) return $scramjetController.route(e);
    await new Promise((r) => setTimeout(r, 100));
  }
  const page = e.request.mode === "navigate";
  return new Response(page ? LOST_PAGE : "", {
    status: 503,
    headers: { "Content-Type": page ? "text/html; charset=utf-8" : "text/plain", "Cache-Control": "no-store" },
  });
}

addEventListener("fetch", (e) => {
  if (new URL(e.request.url).pathname.startsWith("/~/sj/")) e.respondWith(routeWhenReady(e));
});
