// Fausse coquille : parle le protocole v1 et garde la trace des messages reçus dans `log`.
const APP = `http://localhost:${Number(location.port) - 1}`;
const tabs = new Map();
let selected = "";
globalThis.log = [];
globalThis.behaviour = { silent: false, clear: true, history: false, ...globalThis.presetBehaviour };
globalThis.say = (type, data = {}) => parent.postMessage({ navio: 1, type, ...data }, APP);
globalThis.current = () => selected;

function show() {
  const tab = tabs.get(selected);
  document.getElementById("title").textContent = tab ? `Page de ${new URL(tab.list[tab.at]).hostname}` : "Aucun onglet";
  document.getElementById("url").textContent = tab?.list[tab.at] ?? "";
}
function announce(tabId) {
  const tab = tabs.get(tabId);
  const url = tab.list[tab.at];
  tellHistory(tabId);
  say("tab:loading", { tabId, loading: true });
  setTimeout(() => {
    if (!tabs.has(tabId)) return;
    const { hostname } = new URL(url);
    if (hostname === "panne.example") { say("tab:error", { tabId, url, message: "Ce site est introuvable. Vérifiez l'adresse." }); return; }
    if (hostname === "lent.example") return;
    say("tab:url", { tabId, url });
    say("tab:title", { tabId, title: `Titre de ${hostname}` });
    say("tab:loading", { tabId, loading: false });
    show();
  }, 30);
}
function tellHistory(tabId) {
  const { list, at } = tabs.get(tabId);
  if (behaviour.history) say("tab:history", { tabId, canBack: at > 0, canForward: at < list.length - 1 });
}
const actions = {
  "tab:create"({ tabId, url }) { tabs.set(tabId, { list: [url], at: 0 }); announce(tabId); },
  "tab:navigate"({ tabId, url }) { const t = tabs.get(tabId); t.list.splice(t.at + 1, Infinity, url); t.at++; announce(tabId); },
  "tab:select"({ tabId }) { selected = tabId; show(); },
  "tab:close"({ tabId }) { tabs.delete(tabId); show(); },
  "tab:back"({ tabId }) { const t = tabs.get(tabId); if (t.at) { t.at--; announce(tabId); } },
  "tab:forward"({ tabId }) { const t = tabs.get(tabId); if (t.at < t.list.length - 1) { t.at++; announce(tabId); } },
  "tab:reload"({ tabId }) { announce(tabId); },
  "tab:stop"() {},
  "data:clear"() { if (behaviour.clear) { tabs.clear(); show(); say("data:cleared"); } },
};
addEventListener("message", ({ data, origin, source }) => {
  if (origin !== APP || source !== parent || data?.navio !== 1) return;
  log.push(data);
  actions[data.type]?.(data);
});
if (!behaviour.silent) say("ready");
