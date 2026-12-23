// Navio's shortcuts while a page has the focus.
const mac = /mac|iphone|ipad/i.test(navigator.userAgentData?.platform ?? navigator.platform ?? "");

const isEditable = (node) => node?.nodeType === 1
  && (node.isContentEditable || /^(input|textarea|select)$/i.test(node.localName));

/** Name of the shortcut for a keydown event, or null. */
export function shortcutFor(e, { onMac = mac, editable = false } = {}) {
  if (e.isComposing || e.getModifierState?.("AltGraph")) return null;
  const mod = onMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  // keyCode follows the keyboard layout even when Alt changes the character (macOS, AZERTY); `key` and `code` do not.
  const letter = String.fromCharCode(e.keyCode);
  if (e.key === "F5" && !e.altKey && !e.metaKey) return "reload";
  if (mod && !e.altKey) {
    if (letter === "R") return "reload";
    if (e.shiftKey) return null;
    return { L: "focusurl", T: "newtab", W: "closetab" }[letter] ?? null; // browsers keep T and W, except in app windows
  }
  if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === "Tab") return e.shiftKey ? "prevtab" : "nexttab";
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    if (e.key === "PageDown") return "nexttab";
    if (e.key === "PageUp") return "prevtab";
    if (onMac && editable) return null; // Option + letter types a character there
    return { L: "focusurl", T: "newtab", W: "closetab" }[letter] ?? null;
  }
  return null;
}

export function watchShortcuts(win, listen, onShortcut) {
  listen(win, "keydown", (e) => {
    if (!e.isTrusted) return;
    const name = shortcutFor(e, { editable: isEditable(e.composedPath()[0]) });
    if (!name) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!e.repeat) onShortcut(name);
  });
}
