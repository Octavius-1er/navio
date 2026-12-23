// Pauses the videos and sounds of a tab. Sound made with Web Audio alone is not a media element: it goes on.
const pause = (element) => { if (!element.paused) HTMLMediaElement.prototype.pause.call(element); };

export class Media {
  /** Elements started by scripts: `new Audio(url).play()` is in no document. */
  #started = new Set();

  add(element) {
    for (const ref of this.#started) if (!ref.deref()) this.#started.delete(ref);
    for (const ref of this.#started) if (ref.deref() === element) return;
    this.#started.add(new WeakRef(element));
  }

  /** `win`: the top window of the tab. */
  pause(win) {
    for (const ref of this.#started) { const element = ref.deref(); if (element) pause(element); }
    this.#pauseIn(win);
  }

  #pauseIn(win) {
    const walk = (root) => {
      for (const element of root.querySelectorAll("*")) {
        if (/^(video|audio)$/i.test(element.localName)) pause(element);
        if (element.shadowRoot) walk(element.shadowRoot);
      }
    };
    try {
      walk(win.document);
      for (let i = 0; i < win.length; i++) this.#pauseIn(win[i]); // frames in shadow roots included
    } catch { /* a viewer of the browser, or another origin */ }
  }
}
