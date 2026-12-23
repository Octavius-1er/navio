// Champ d’adresse et de recherche avec suggestions (barre du haut et page de démarrage).
import { ENGINES, describeUrl, joinLines, parseInput } from "./address.js";
import { h, icon } from "./dom.js";

const REASONS = {
  blocked: (result) => `Navio n’ouvre pas les adresses «\u00a0${result.scheme}:\u00a0». Seules les adresses http et https sont acceptées.`,
  invalid: () => "Cette adresse n’est pas valide. Vérifiez-la, ou écrivez des mots pour lancer une recherche.",
};
let count = 0;

/**
 * `form` contient l’input et reçoit la liste. `go(url, {newTab})` ouvre une adresse.
 * `library` fournit les suggestions et le moteur.
 */
export function createOmnibox({ form, input, library, go, onEscape = () => {} }) {
  const id = `suggestions-${++count}`;
  const list = h("ul", { role: "listbox", id, "aria-label": "Suggestions" });
  const problem = h("p", { class: "omnibox-problem", role: "alert", id: `${id}-problem` });
  const popup = h("div", { class: "suggestions", hidden: true }, problem, list);
  form.append(popup);
  let options = [];
  let active = -1;

  for (const [key, value] of Object.entries({
    role: "combobox", "aria-autocomplete": "list", "aria-expanded": "false", "aria-controls": id,
    autocomplete: "off", autocapitalize: "none", autocorrect: "off", spellcheck: "false", enterkeyhint: "go",
  })) input.setAttribute(key, value);

  function close() {
    popup.hidden = true;
    options = [];
    active = -1;
    list.replaceChildren();
    problem.textContent = "";
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    input.removeAttribute("aria-invalid");
    input.removeAttribute("aria-describedby");
  }

  function show(message = "") {
    problem.textContent = message;
    problem.hidden = !message;
    list.hidden = !options.length;
    popup.hidden = !message && !options.length;
    input.setAttribute("aria-expanded", String(options.length > 0));
    if (message) {
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", problem.id);
    } else {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
    }
  }

  function mark(index) {
    active = index;
    [...list.children].forEach((node, i) => node.setAttribute("aria-selected", String(i === index)));
    if (index >= 0) {
      input.setAttribute("aria-activedescendant", list.children[index].id);
      list.children[index].scrollIntoView({ block: "nearest" });
    } else input.removeAttribute("aria-activedescendant");
  }

  function update() {
    const result = parseInput(input.value, library.engine);
    if (result.kind === "empty") { close(); return; }
    options = [];
    if (result.kind === "search") options.push({ url: result.url, icon: "search", title: result.query, detail: `Rechercher avec ${ENGINES[library.engine].name}` });
    if (result.kind === "url") options.push({ url: result.url, icon: "globe", title: `Aller sur ${describeUrl(result.url).host}`, detail: describeUrl(result.url).rest.slice(0, 200) });
    if (result.kind !== "blocked") {
      for (const item of library.suggest(input.value)) {
        if (item.url === result.url) continue;
        const { host, rest } = describeUrl(item.url);
        options.push({ url: item.url, icon: item.bookmarked ? "star" : "clock", title: item.title || host, host, detail: rest.slice(0, 200) });
      }
    }
    list.replaceChildren(...options.map((option, index) => h("li", {
      role: "option", id: `${id}-${index}`, "aria-selected": "false",
      onpointerdown: (event) => event.preventDefault(), // garde le focus dans le champ
      onclick: (event) => open(option.url, event.ctrlKey || event.metaKey),
      onauxclick: (event) => { if (event.button === 1) open(option.url, true); },
    }, icon(option.icon), h("span", { class: "option-title" }, option.title),
    h("span", { class: "option-detail" }, option.host && h("b", {}, option.host), option.detail))));
    active = -1;
    input.removeAttribute("aria-activedescendant");
    show(result.kind === "blocked" ? REASONS.blocked(result) : "");
  }

  function open(url, newTab = false) {
    close();
    input.blur();
    go(url, { newTab });
  }

  function submit(newTab = false) {
    if (active >= 0) { open(options[active].url, newTab); return; }
    const result = parseInput(input.value, library.engine);
    if (result.url) open(result.url, newTab);
    else if (result.kind !== "empty") { options = []; list.replaceChildren(); show(REASONS[result.kind](result)); }
  }

  input.addEventListener("input", update);
  input.addEventListener("paste", (event) => {
    // Sans cela, le navigateur remplace chaque retour à la ligne par une espace, et l’adresse devient une recherche.
    const text = event.clipboardData?.getData("text/plain") ?? "";
    const joined = joinLines(text);
    if (joined === text) return;
    event.preventDefault();
    document.execCommand("insertText", false, joined); // garde l’annulation (Ctrl+Z)
  });
  input.addEventListener("blur", close);
  input.addEventListener("keydown", (event) => {
    if (event.isComposing) return; // saisie japonaise, chinoise…
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!options.length) { update(); return; }
      const step = event.key === "ArrowDown" ? 1 : -1;
      // -1 représente le texte tapé.
      mark(((active + 1 + step + options.length + 1) % (options.length + 1)) - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      submit(event.altKey);
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (popup.hidden) onEscape();
      else close();
    }
  });
  form.addEventListener("submit", (event) => { event.preventDefault(); submit(); });
  return { close };
}
