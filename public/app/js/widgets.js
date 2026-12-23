// Messages, boîtes de dialogue et menu.
import { $, h, icon, iconButton } from "./dom.js";

/** Annonce discrète pour les lecteurs d’écran. */
export function announce(message) {
  $("live").textContent = "";
  requestAnimationFrame(() => { $("live").textContent = message; });
}

/** Message bref en bas de l’écran. `action` = {label, run}. */
export function toast(message, { action = null, duration = 7000 } = {}) {
  const box = $("toasts");
  const text = String(message ?? "").slice(0, 400);
  if (!text) return;
  for (const old of box.children) if (old.firstChild.textContent === text) old.remove();
  while (box.children.length >= 3) box.firstChild.remove();
  const close = () => { clearTimeout(timer); node.remove(); };
  const node = h("div", { class: "toast" },
    h("p", {}, text),
    action && h("button", { type: "button", class: "text-button", onclick() { close(); action.run(); } }, action.label),
    iconButton("close", "Fermer le message", close));
  let timer = setTimeout(close, duration);
  const hold = () => clearTimeout(timer);
  const release = () => { clearTimeout(timer); timer = setTimeout(close, 3000); };
  node.addEventListener("pointerenter", hold);
  node.addEventListener("focusin", hold);
  node.addEventListener("pointerleave", release);
  node.addEventListener("focusout", release);
  box.append(node);
}

let titles = 0;

/**
 * Ouvre une boîte modale. `build(close)` renvoie le contenu ; la promesse donne la valeur passée à close (undefined si Échap).
 */
export function openDialog(title, build, { closable = true } = {}) {
  const back = document.activeElement;
  return new Promise((resolve) => {
    let result;
    const titleId = `dialog-title-${++titles}`;
    const dialog = h("dialog", { class: "dialog", "aria-labelledby": titleId });
    const close = (value) => { result = value; dialog.close(); };
    dialog.append(h("h2", { id: titleId }, title), ...[build(close)].flat());
    dialog.addEventListener("cancel", (event) => { if (!closable) event.preventDefault(); });
    dialog.addEventListener("keydown", (event) => { if (!closable && event.key === "Escape") event.preventDefault(); });
    dialog.addEventListener("click", (event) => { if (closable && event.target === dialog) close(); });
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (back?.isConnected) back.focus({ preventScroll: true });
      resolve(result);
    });
    document.body.append(dialog);
    dialog.showModal();
    dialog.scrollTop = 0; // le bouton qui reçoit le focus peut être tout en bas
  });
}

export async function confirmDialog({ title, body, action, danger = false }) {
  const answer = await openDialog(title, (close) => [
    ...[body].flat().map((part) => (typeof part === "string" ? h("p", {}, part) : part)),
    h("div", { class: "dialog-actions" },
      h("button", { type: "button", class: "button", autofocus: true, onclick: () => close(false) }, "Annuler"),
      h("button", { type: "button", class: danger ? "button danger" : "button primary", onclick: () => close(true) }, action)),
  ]);
  return answer === true;
}

/** Comme confirmDialog, mais il faut taper `word`. Pour ce qui ne peut pas être récupéré. */
export async function typedConfirm({ word, title, body, action }) {
  const answer = await openDialog(title, (close) => {
    const input = h("input", { type: "text", id: "confirm-word", autocomplete: "off", autocapitalize: "characters", spellcheck: "false", autofocus: true });
    const problem = h("p", { class: "field-problem", role: "alert", id: "confirm-problem" });
    return [
      ...body.map((part) => (typeof part === "string" ? h("p", {}, part) : part)),
      h("form", {
        class: "fields", novalidate: true,
        onsubmit(event) {
          event.preventDefault();
          if (input.value.trim().toUpperCase() === word) { close(true); return; }
          problem.textContent = `Tapez exactement ${word} pour confirmer.`;
          input.setAttribute("aria-invalid", "true");
          input.setAttribute("aria-describedby", problem.id);
          input.focus();
        },
      }, h("label", { for: input.id }, `Pour confirmer, tapez ${word}`), input, problem,
      h("div", { class: "dialog-actions" },
        h("button", { type: "button", class: "button", onclick: () => close(false) }, "Annuler"),
        h("button", { type: "submit", class: "button danger" }, action))),
    ];
  });
  return answer === true;
}

/** Menu déroulant. `items()` renvoie [{icon,label,hint,run,href,checked,phoneOnly} | null]. */
export function createMenu({ button, menu, items }) {
  const entries = () => [...menu.querySelectorAll("[role^=menuitem]")].filter((node) => node.offsetParent);
  const isOpen = () => !menu.hidden;

  function close(focusButton = false) {
    if (!isOpen()) return;
    menu.hidden = true;
    menu.replaceChildren();
    button.setAttribute("aria-expanded", "false");
    if (focusButton) button.focus();
  }

  function open(last = false) {
    menu.replaceChildren(...items().map((item) => {
      if (!item) return h("div", { role: "separator" });
      const props = {
        role: "menuitem", tabindex: "-1", class: item.phoneOnly ? "phone-only" : null,
        "aria-keyshortcuts": item.keys,
      };
      const content = [icon(item.icon), h("span", { class: "menu-label" }, item.label), item.hint && h("kbd", { "aria-hidden": "true" }, item.hint)];
      if (item.href) return h("a", { ...props, href: item.href, target: "_blank", rel: "noopener noreferrer", onclick: () => close() }, content);
      return h("button", { ...props, type: "button", onclick() { close(true); item.run(); } }, content);
    }));
    menu.hidden = false;
    menu.scrollTop = 0;
    button.setAttribute("aria-expanded", "true");
    entries().at(last ? -1 : 0)?.focus({ preventScroll: true });
  }

  button.addEventListener("click", () => (isOpen() ? close() : open()));
  button.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    open(event.key === "ArrowUp");
  });
  menu.addEventListener("keydown", (event) => {
    const list = entries();
    const index = list.indexOf(document.activeElement);
    const go = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: -1 }[event.key];
    if (go !== undefined) { event.preventDefault(); list.at(go % list.length)?.focus(); }
    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); }
    else if (event.key === "Tab") close();
    else if (event.key === " " && document.activeElement.tagName === "A") { event.preventDefault(); document.activeElement.click(); }
    else if (event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const letter = event.key.toLowerCase();
      const found = [...list.slice(index + 1), ...list.slice(0, index + 1)]
        .find((node) => node.querySelector(".menu-label").textContent.toLowerCase().startsWith(letter));
      found?.focus();
    }
  });
  addEventListener("pointerdown", (event) => { if (isOpen() && !menu.contains(event.target) && !button.contains(event.target)) close(); });
  // Un clic dans la page affichée n’arrive pas ici : la fenêtre perd seulement le focus.
  addEventListener("blur", () => close());
  return { close, isOpen };
}
