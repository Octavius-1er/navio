// Bande d’onglets : sélection, fermeture, réorganisation (souris et clavier), défilement.
import { badge, h, icon } from "./dom.js";
import { announce } from "./widgets.js";

const DRAG_THRESHOLD = 6;

/** `on` = {select(id), close(id), move(id, index)} */
export function createTabStrip({ list, previous, next, on }) {
  const nodes = new Map();
  let order = [];
  let selected = "";
  let drag = null;

  const tabOf = (id) => nodes.get(id)?.tab;
  const labelOf = (id) => nodes.get(id)?.title.textContent ?? "";

  function create(id) {
    const title = h("span", { class: "tab-title" });
    const mark = h("span", { class: "tab-mark" });
    const tab = h("div", { role: "tab", id: `tab-${id}`, class: "tab-button", "aria-controls": "view", "aria-keyshortcuts": "Delete Alt+Shift+ArrowLeft Alt+Shift+ArrowRight" }, mark, title);
    const close = h("button", { type: "button", class: "tab-close", tabindex: "-1", onclick(event) { event.stopPropagation(); on.close(id); } }, icon("close"));
    const root = h("div", { class: "tab", role: "presentation" }, tab, close);
    root.addEventListener("click", () => { if (!drag?.moved) on.select(id); });
    root.addEventListener("mousedown", (event) => { if (event.button === 1) event.preventDefault(); });
    root.addEventListener("auxclick", (event) => { if (event.button === 1) { event.preventDefault(); on.close(id); } });
    root.addEventListener("pointerdown", (event) => startDrag(event, id, root));
    tab.addEventListener("keydown", (event) => onKey(event, id));
    list.append(root);
    return { root, tab, title, mark, close, key: "" };
  }

  function onKey(event, id) {
    const index = order.indexOf(id);
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (step && event.altKey && event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      const to = index + step;
      if (to < 0 || to >= order.length) return;
      on.move(id, to);
      tabOf(id)?.focus();
      announce(`${labelOf(id)}\u00a0: position ${to + 1} sur ${order.length}`);
    } else if (event.altKey || event.ctrlKey || event.metaKey) {
      // Laisse passer les raccourcis généraux.
    } else if (step || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const to = event.key === "Home" ? 0 : event.key === "End" ? order.length - 1 : (index + step + order.length) % order.length;
      tabOf(order[to])?.focus();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      on.select(id);
    } else if (event.key === "Delete") {
      event.preventDefault();
      on.close(id);
      tabOf(selected)?.focus();
    }
  }

  function startDrag(event, id, root) {
    // Au doigt, le geste sert à faire défiler la bande.
    if (event.button !== 0 || event.pointerType === "touch" || event.target.closest(".tab-close")) return;
    drag = { id, root, from: event.clientX, moved: false, pointer: event.pointerId };
    root.addEventListener("pointermove", moveDrag);
    root.addEventListener("pointerup", endDrag);
    root.addEventListener("pointercancel", endDrag);
  }

  function moveDrag(event) {
    if (!drag || event.pointerId !== drag.pointer) return;
    const { root } = drag;
    if (!drag.moved) {
      if (Math.abs(event.clientX - drag.from) < DRAG_THRESHOLD) return;
      drag.moved = true;
      root.setPointerCapture(event.pointerId);
      root.classList.add("dragging");
    }
    const place = (x) => { root.style.transform = `translateX(${x}px)`; };
    let offset = event.clientX - drag.from;
    // Ce sont les voisins que l’on déplace : l’onglet saisi garde ainsi la capture du pointeur.
    for (let guard = 0; guard < order.length; guard++) {
      const before = root.previousElementSibling;
      const after = root.nextElementSibling;
      const start = root.offsetLeft;
      if (offset < 0 && before && -offset > before.offsetWidth / 2) root.after(before);
      else if (offset > 0 && after && offset > after.offsetWidth / 2) root.before(after);
      else break;
      const shift = root.offsetLeft - start;
      drag.from += shift;
      offset -= shift;
    }
    if (!root.previousElementSibling) offset = Math.max(0, offset);
    if (!root.nextElementSibling) offset = Math.min(0, offset);
    place(offset);
    const box = list.getBoundingClientRect();
    if (event.clientX < box.left + 24) list.scrollLeft -= 12;
    else if (event.clientX > box.right - 24) list.scrollLeft += 12;
  }

  function endDrag() {
    if (!drag) return;
    const { root, id, moved } = drag;
    root.removeEventListener("pointermove", moveDrag);
    root.removeEventListener("pointerup", endDrag);
    root.removeEventListener("pointercancel", endDrag);
    root.classList.remove("dragging");
    root.style.transform = "";
    const index = [...list.children].indexOf(root);
    // Le clic qui suit le relâchement ne doit rien sélectionner.
    setTimeout(() => { if (drag?.root === root) drag = null; }, 0);
    if (moved) on.move(id, index);
  }

  const scrollable = () => list.scrollWidth > list.clientWidth + 1;
  function updateScroll() {
    const overflow = scrollable();
    previous.hidden = next.hidden = !overflow;
    previous.disabled = list.scrollLeft <= 1;
    next.disabled = list.scrollLeft + list.clientWidth >= list.scrollWidth - 1;
  }
  const scrollBy = (direction) => list.scrollBy({ left: direction * list.clientWidth * 0.7, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  previous.addEventListener("click", () => scrollBy(-1));
  next.addEventListener("click", () => scrollBy(1));
  list.addEventListener("scroll", updateScroll, { passive: true });
  list.addEventListener("wheel", (event) => {
    if (!scrollable() || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    event.preventDefault();
    list.scrollLeft += event.deltaY;
  }, { passive: false });
  new ResizeObserver(updateScroll).observe(list);

  return {
    /** tabs = [{id,title,host,icon,loading,start}] */
    render(tabs, activeId) {
      const ids = tabs.map((tab) => tab.id);
      for (const [id, node] of nodes) if (!ids.includes(id)) { node.root.remove(); nodes.delete(id); }
      for (const tab of tabs) {
        if (!nodes.has(tab.id)) nodes.set(tab.id, create(tab.id));
        const node = nodes.get(tab.id);
        const active = tab.id === activeId;
        node.root.classList.toggle("active", active);
        node.tab.setAttribute("aria-selected", String(active));
        node.tab.tabIndex = active ? 0 : -1;
        node.tab.toggleAttribute("aria-busy", tab.loading);
        if (tab.loading) node.tab.setAttribute("aria-busy", "true");
        const key = JSON.stringify([tab.title, tab.host, tab.icon, tab.loading, tab.start]);
        if (key === node.key) continue;
        node.key = key;
        node.title.textContent = tab.title;
        node.root.title = tab.host && tab.host !== tab.title ? `${tab.title}\n${tab.host}` : tab.title;
        node.close.setAttribute("aria-label", `Fermer l’onglet ${tab.title}`);
        node.mark.replaceChildren(
          tab.loading ? h("span", { class: "spinner", "aria-hidden": "true" })
            : tab.start ? h("img", { src: "/img/logo.svg", alt: "", class: "tab-logo" })
            : badge(tab.host, tab.host, tab.icon));
      }
      if (!drag?.moved) {
        ids.forEach((id, index) => {
          const { root } = nodes.get(id);
          if (list.children[index] !== root) list.insertBefore(root, list.children[index] ?? null);
        });
      }
      order = ids;
      updateScroll(); // les flèches réduisent la bande : à faire avant de montrer l’onglet choisi
      if (selected !== activeId) {
        selected = activeId;
        nodes.get(activeId)?.root.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      updateScroll();
    },
    focus: (id) => tabOf(id)?.focus(),
    hasFocus: () => list.contains(document.activeElement),
  };
}
