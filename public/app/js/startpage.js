// Page de démarrage : recherche, raccourcis modifiables, sites récents.
import { ENGINES, describeUrl, parseInput, shortHost } from "./address.js";
import { $, badge, h, icon } from "./dom.js";
import { createOmnibox } from "./omnibox.js";
import { confirmDialog, openDialog, toast } from "./widgets.js";

export function createStartPage({ library, go, temporary }) {
  let editing = false;
  const field = $("start-input");
  createOmnibox({ form: $("start-form"), input: field, library, go });

  const engine = $("start-engine");
  engine.append(...Object.entries(ENGINES).map(([value, { name }]) => h("option", { value }, name)));
  engine.addEventListener("change", () => library.setEngine(engine.value));

  $("start-temporary").hidden = !temporary;
  $("start-edit").addEventListener("click", () => { editing = !editing; render(); });
  $("start-restore").addEventListener("click", async () => {
    if (await confirmDialog({
      title: "Rétablir la liste d’origine\u00a0?",
      body: "Les raccourcis que vous avez ajoutés ou modifiés seront perdus.",
      action: "Rétablir", danger: true,
    })) library.restoreShortcuts();
  });

  function openLink(event, url) {
    event.preventDefault();
    go(url, { newTab: event.ctrlKey || event.metaKey || event.button === 1 });
  }

  // Un vrai lien ouvrirait le site hors de Navio (clic droit, glisser) : on utilise donc des boutons.
  function tile(item, position) {
    const { host } = describeUrl(item.u);
    return h("li", {}, h("button", {
      type: "button", class: "tile", title: host,
      "aria-label": editing ? `Modifier ${item.t}` : `${item.t}, ${host}`,
      onclick: (event) => (editing ? editShortcut(item, position) : openLink(event, item.u)),
      onauxclick: (event) => { if (event.button === 1 && !editing) openLink(event, item.u); },
    }, badge(item.t, host), h("span", { class: "tile-name" }, item.t), editing && h("span", { class: "tile-pencil" }, icon("pencil"))));
  }

  async function editShortcut(item = null, position = library.shortcuts.length) {
    const total = library.shortcuts.length;
    await openDialog(item ? "Modifier le raccourci" : "Ajouter un raccourci", (close) => {
      const address = h("input", { type: "text", id: "shortcut-url", value: item?.u ?? "", autocomplete: "off", autocapitalize: "none", spellcheck: "false", inputmode: "url", maxlength: "2048", placeholder: "exemple.fr", autofocus: true });
      const name = h("input", { type: "text", id: "shortcut-name", value: item?.t ?? "", autocomplete: "off", maxlength: "40" });
      const place = h("select", { id: "shortcut-place" }, Array.from({ length: total }, (_, i) => h("option", { value: String(i) }, `${i + 1} sur ${total}`)));
      place.value = String(position);
      const problem = h("p", { class: "field-problem", role: "alert" });
      const save = (event) => {
        event.preventDefault();
        const result = parseInput(address.value);
        if (result.kind !== "url") {
          problem.textContent = "Écrivez l’adresse d’un site, par exemple «\u00a0exemple.fr\u00a0».";
          address.setAttribute("aria-invalid", "true");
          address.focus();
          return;
        }
        if (!library.setShortcut(result.url, name.value, item?.u ?? null)) {
          problem.textContent = "La page de démarrage est pleine. Supprimez d’abord un raccourci.";
          return;
        }
        if (item) library.moveShortcut(result.url, Number(place.value) - library.shortcuts.findIndex((other) => other.u === result.url));
        close();
      };
      return h("form", { class: "fields", onsubmit: save },
        h("label", { for: "shortcut-url" }, "Adresse"), address, problem,
        h("label", { for: "shortcut-name" }, "Nom (facultatif)"), name,
        item && total > 1 && [h("label", { for: "shortcut-place" }, "Position"), place],
        h("div", { class: "dialog-actions" },
          item && h("button", { type: "button", class: "button danger-text", onclick() { library.removeShortcut(item.u); close(); toast(`${item.t} retiré de la page de démarrage.`); } }, "Supprimer"),
          h("button", { type: "button", class: "button", onclick: () => close() }, "Annuler"),
          h("button", { type: "submit", class: "button primary" }, "Enregistrer")));
    });
    // La liste a été redessinée : on rend le focus à un élément stable.
    if (document.activeElement === document.body) $("start-edit").focus();
  }

  function render() {
    engine.value = library.engine;
    $("start-tiles").replaceChildren(
      ...library.shortcuts.map(tile),
      h("li", {}, h("button", { type: "button", class: "tile tile-add", onclick: () => editShortcut() }, h("span", { class: "badge", "aria-hidden": "true" }, icon("plus")), h("span", { class: "tile-name" }, "Ajouter"))));
    $("start-edit").textContent = editing ? "Terminé" : "Modifier";
    $("start-edit").setAttribute("aria-pressed", String(editing));
    $("start-restore").hidden = !editing;

    const recent = library.recentSites(6);
    $("start-recent").hidden = !recent.length;
    $("start-recent-list").replaceChildren(...recent.map((item) => {
      const host = shortHost(item.u);
      return h("li", {}, h("button", {
        type: "button", class: "recent",
        onclick: (event) => openLink(event, item.u),
        onauxclick: (event) => { if (event.button === 1) openLink(event, item.u); },
      }, badge(host, host), h("span", { class: "recent-title" }, item.t || host), h("span", { class: "recent-host" }, host)));
    }));
  }

  library.addEventListener("change", render);
  render();
  return {
    focus: () => field.focus({ preventScroll: true }),
    clear() { field.value = ""; if (editing) { editing = false; render(); } },
  };
}
