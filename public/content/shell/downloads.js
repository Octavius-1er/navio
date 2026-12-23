// Files that a tab receives instead of a page: which ones the browser saves, and under what name.
import { escapeHtml, staticPage } from "./errors.js";

/** Types under text/ that browsers save. The others are shown. */
const SAVED_TEXT = /^text\/(csv|x-csv|comma-separated-values|tsv|tab-separated-values|calendar|x-v?calendar|vcalendar|vcard|x-vcard|x-vcf|directory|ldif|x?-?qif|ofx|rtf)$/;
const SHOWN = new RegExp("^(text/.+|application/(json|xml|javascript|ecmascript|x-javascript|xhtml\\+xml|.+\\+(json|xml))"
  + "|image/(png|jpe?g|pjpeg|gif|webp|avif|apng|bmp|x-ms-bmp|svg\\+xml|x-icon|vnd\\.microsoft\\.icon)"
  + "|(video|audio)/(mp4|webm|ogg|mpeg|mp3|x-m4a|x-m4v|aac|wav|x-wav|wave|flac|x-flac)|application/ogg|multipart/x-mixed-replace)$");

const typeOf = (contentType) => (contentType ?? "").split(";")[0].trim().toLowerCase();
export const isAttachment = (disposition) => /^\s*attachment\b/i.test(disposition ?? "");
export const isPdf = (contentType) => /^(application|text)\/(x-)?pdf$/.test(typeOf(contentType));
export const isHtml = (contentType) => /^(text\/html|application\/xhtml\+xml)$/.test(typeOf(contentType));

/** Does a browser save this type instead of showing it? Without a type it looks at the content: false. */
export function isSaved(contentType) {
  const type = typeOf(contentType);
  return type.includes("/") && (SAVED_TEXT.test(type) || !SHOWN.test(type));
}

/** `name` made safe on every system. It may become empty. */
export function safeName(name) {
  // Separators, characters Windows refuses, control characters, and those that reverse the reading direction.
  name = name.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, "").replace(/[\\/:*?"<>|]/g, "_").replace(/^[.\s]+|[.\s]+$/g, "");
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `_${name}`;
  const letters = [...name];
  if (letters.length > 120) {
    const end = /\.[a-z\d]{1,10}$/i.exec(name)?.[0] ?? "";
    name = letters.slice(0, 120 - end.length).join("") + end;
  }
  return name;
}

/** A name for the file at `url`. */
export function fileName(url) {
  const { pathname, hostname } = new URL(url);
  let name = pathname.split("/").filter(Boolean).pop() ?? "";
  try { name = decodeURIComponent(name); } catch { /* not UTF-8: keep it encoded */ }
  return safeName(name) || hostname.replace(/[^\w.-]/g, "_") || "fichier";
}

/** Content-Disposition of RFC 6266: a plain name for old readers, then the exact one. */
export function attachment(name) {
  const plain = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const exact = encodeURIComponent(name).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${plain}"; filename*=UTF-8''${exact}`;
}

/** The header to use for a file, or null to leave the response as it is. */
export function dispositionFor(url, contentType, disposition) {
  if (isAttachment(disposition)) return /;\s*filename\*?\s*=/i.test(disposition) ? null : attachment(fileName(url));
  return isSaved(contentType) ? attachment(fileName(url)) : null;
}

/** Saves a blob: or data: address of this origin. */
export function saveLocal(href, name) {
  const link = document.createElement("a");
  link.href = href;
  link.download = name;
  link.click();
}

/**
 * Files asked for with <a download>. The browser would fetch such a link without the service worker, so each one is
 * loaded in a hidden frame instead, and its response is marked as a file. The page and its tab do not move.
 */
export class Saves {
  #pending = new Map(); // by proxied address

  /**
   * `name`: value of the attribute. `page`: real address of the page. `follow(url)`: treats the link as an ordinary one.
   */
  start(address, { name, page, follow }) {
    if (this.#pending.has(address) || this.#pending.size >= 20) return;
    const frame = document.createElement("iframe");
    frame.hidden = true;
    document.body.append(frame);
    const save = { address, name, page, follow, frame };
    save.timer = setTimeout(() => this.#end(save), 120_000);
    this.#pending.set(address, save);
    frame.contentWindow.location.replace(address);
  }

  has(address) { return this.#pending.has(address); }

  #end(save) {
    clearTimeout(save.timer);
    this.#pending.delete(save.address);
    setTimeout(() => save.frame.remove(), 10_000); // the browser needs a moment to take the file over
  }

  /** The request comes from the shell: name the page instead. */
  asked(address, init) {
    const save = this.#pending.get(address);
    if (!save) return;
    const referer = new URL(save.page);
    referer.hash = "";
    init.headers = [...init.headers.filter(([key]) => key.toLowerCase() !== "referer"), ["Referer", referer.href]];
  }

  /** Before Scramjet reads the body: a page saved as a file must not be rewritten. */
  received(address, response) {
    const save = this.#pending.get(address);
    if (!save || (response.status >= 300 && response.status < 400)) return;
    const isType = ([key]) => key.toLowerCase() === "content-type";
    save.type = response.rawHeaders.find(isType)?.[1];
    response.rawHeaders = [...response.rawHeaders.filter((header) => !isType(header)), ["Content-Type", "application/octet-stream"]];
    response.headers.set("Content-Type", "application/octet-stream"); // the same list again: Scramjet reads this one
  }

  /** Makes the response a file. `url`: the real address. */
  answer(address, url, props) {
    const save = this.#pending.get(address), { status, headers } = props.response;
    if (status >= 300 && status < 400 && headers.get("location")) {
      this.#pending.delete(address);
      save.address = new URL(headers.get("location"), address).href;
      this.#pending.set(save.address, save);
      return;
    }
    if (status >= 400) return this.failed(address, url);
    this.#end(save);
    if (new URL(url).origin !== new URL(save.page).origin) { // redirected to another site, which did not agree to this
      props.response = { body: null, status: 204, statusText: "No Content", headers: new $scramjet.ScramjetHeaders() };
      return save.follow(url);
    }
    if (save.type) headers.set("Content-Type", save.type);
    const given = headers.get("content-disposition");
    if (!isAttachment(given) || dispositionFor(url, null, given)) headers.set("Content-Disposition", attachment(safeName(save.name) || fileName(url)));
  }

  /** The browser says nothing of a file that never started: tell the user, over the page. */
  failed(address, url) {
    const save = this.#pending.get(address);
    if (!save) return;
    this.#end(save);
    const message = document.createElement("p");
    message.className = "toast";
    message.setAttribute("role", "alert");
    message.textContent = `Le téléchargement de « ${safeName(save.name) || fileName(url)} » a échoué.`;
    document.body.append(message);
    setTimeout(() => message.remove(), 6000);
  }
}

/** Browsers refuse to run their PDF viewer in a sandboxed frame, and Navio needs the sandbox. */
export const pdfPage = (name) => staticPage("Document PDF", `<p>Navio ne peut pas afficher les PDF. Vous pouvez télécharger ce document pour l’ouvrir sur votre appareil.</p>
<p><code>${escapeHtml(name)}</code></p><a href="" role="button">Télécharger</a><p id="state" role="status"></p>`);

/** A file received by a tab, kept until its page is left. */
export class HeldFile {
  #stop = new AbortController();
  constructor(name, body) {
    this.name = name;
    const through = new TransformStream();
    this.blob = new Response(through.readable).blob();
    this.blob.catch(() => {}); // told when the user asks for the file
    (new Response(body).body ?? new Blob([]).stream()).pipeTo(through.writable, { signal: this.#stop.signal }).catch(() => {});
  }

  /** Makes the button of `pdfPage` work. */
  attach(doc) {
    const button = doc.querySelector("a"), state = doc.getElementById("state");
    button.addEventListener("click", async (e) => {
      e.preventDefault();
      state.textContent = "Téléchargement en cours…";
      try {
        // Not as a PDF: browsers that show them would replace the page instead of saving.
        const href = URL.createObjectURL(new Blob([await this.blob], { type: "application/octet-stream" }));
        saveLocal(href, /\.pdf$/i.test(this.name) ? this.name : `${this.name}.pdf`);
        setTimeout(() => URL.revokeObjectURL(href), 60_000);
        state.textContent = "";
      } catch { if (!this.#stop.signal.aborted) state.textContent = "Le téléchargement a échoué. Actualisez la page, puis réessayez."; }
    });
  }

  drop() { this.#stop.abort(); }
}
