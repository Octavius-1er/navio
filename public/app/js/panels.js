// Panneaux latéraux « Historique » et « Favoris ».
import { describeUrl } from "./address.js";
import { $, badge, h, icon, iconButton } from "./dom.js";
import { Library } from "./library.js";
import { announce, confirmDialog } from "./widgets.js";

const PAGE = 150;
const dayFormat = new Intl.DateTimeFormat("fr", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
const timeFormat = new Intl.DateTimeFormat("fr", { hour: "2-digit", minute: "2-digit" });

function dayName(time) {
  const day = new Date(time).toDateString();
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === new Date().toDateString()) return "Aujourd’hui";
  if (day === yesterday.toDateString()) return "Hier";
  return dayFormat.format(time);
}

const KINDS = {
  history: {
    title: "Historique", icon: "clock", list: (library) => library.history, remove: (library, url) => library.forget(url),
    empty: "Les pages que vous visitez apparaîtront ici.", removed: "Page retirée de l’historique",
  },
  bookmarks: {
    title: "Favoris", icon: "star", list: (library) => library.bookmarks, remove: (library, url) => library.removeBookmark(url),
    empty: "Aucun favori. Ouvrez un site, puis touchez l’étoile de la barre d’adresse.", removed: "Favori supprimé",
  },
};

export function createPanels({ library, go, temporary }) {
  const side = $("side");
  let kind = null;
  let limit = PAGE;
  let back = null;

  const title = h("h2", { id: "side-title" });
  const search = h("input", { type: "search", class: "side-search", autocomplete: "off", spellcheck: "false" });
  const clear = h("button", { type: "button", class: "text-button danger-text" }, "Tout supprimer");
  const body = h("div", { class: "side-body" });
  side.setAttribute("aria-labelledby", "side-title");
  side.append(
    h("header", { class: "side-header" }, title, iconButton("close", "Fermer le panneau", () => close(true))),
    h("div", { class: "side-tools" }, search, clear), body);

  search.addEventListener("input", () => { limit = PAGE; render(); });
  side.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.preventDefault(); close(true); } });
  clear.addEventListener("click", async () => {
    const history = kind === "history";
    const sure = await confirmDialog({
      title: history ? "Supprimer tout l’historique\u00a0?" : "Supprimer tous les favoris\u00a0?",
      body: "Cette action est définitive.",
      action: "Supprimer", danger: true,
    });
    if (!sure) return;
    if (history) library.clearHistory();
    else library.clearBookmarks();
    search.focus();
  });

  function row(item) {
    const { host, rest } = describeUrl(item.u);
    const name = item.t || host;
    return h("li", { class: "row" },
      h("button", {
        type: "button", class: "row-open", title: item.u.slice(0, 500),
        onclick: (event) => go(item.u, { newTab: event.ctrlKey || event.metaKey }),
        onauxclick: (event) => { if (event.button === 1) go(item.u, { newTab: true }); },
      }, badge(host, host), h("span", { class: "row-title" }, name),
      h("span", { class: "row-detail" }, kind === "history" && `${timeFormat.format(item.a)} · `, h("b", {}, host), rest.slice(0, 200))),
      iconButton("trash", `Supprimer ${name}`, (event) => {
        const rows = [...body.querySelectorAll(".row")];
        const index = rows.indexOf(event.currentTarget.closest(".row"));
        KINDS[kind].remove(library, item.u);
        announce(KINDS[kind].removed);
        (body.querySelectorAll(".row > .icon-button")[Math.min(index, rows.length - 2)] ?? search).focus();
      }));
  }

  function render() {
    if (!kind) return;
    const { list, empty } = KINDS[kind];
    const all = list(library);
    const found = Library.filter(all, search.value);
    clear.hidden = !all.length;
    const scroll = body.scrollTop;
    if (!found.length) {
      const text = all.length ? "Aucun résultat pour cette recherche."
        : kind === "history" && temporary ? "Session temporaire\u00a0: l’historique n’est pas enregistré." : empty;
      body.replaceChildren(h("p", { class: "side-empty" }, icon(KINDS[kind].icon), text));
      return;
    }
    const parts = [];
    let day = null;
    let current = null;
    for (const item of found.slice(0, limit)) {
      const name = kind === "history" ? dayName(item.a) : "";
      if (name !== day) {
        day = name;
        current = h("ul", {});
        if (name) parts.push(h("h3", {}, name));
        parts.push(current);
      }
      current.append(row(item));
    }
    if (found.length > limit) parts.push(h("button", { type: "button", class: "button side-more", onclick() { limit += PAGE; render(); } }, "Afficher la suite"));
    body.replaceChildren(...parts);
    body.scrollTop = scroll;
  }

  function open(name) {
    if (!side.contains(document.activeElement)) back = document.activeElement;
    kind = name;
    limit = PAGE;
    title.textContent = KINDS[name].title;
    search.value = "";
    search.placeholder = name === "history" ? "Rechercher dans l’historique" : "Rechercher dans les favoris";
    search.setAttribute("aria-label", search.placeholder);
    side.hidden = false;
    body.scrollTop = 0;
    render();
    search.focus({ preventScroll: true });
  }

  function close(focusBack = false) {
    if (side.hidden) return;
    side.hidden = true;
    kind = null;
    body.replaceChildren();
    if (focusBack) (back?.isConnected && back !== document.body ? back : $("menu-button")).focus();
  }

  library.addEventListener("change", render);
  return { open, close, has: (name) => Object.hasOwn(KINDS, name), get current() { return kind; } };
}
