// Per-tab history. The browser keeps ONE history for all frames of a window, so `history.back()` in a tab
// could move another tab. Each tab therefore records its own entries, and uses the browser's traversal
// (which keeps the page state) only when no other tab moved in between; otherwise the page is loaded again.
const MAX_ENTRIES = 200;

export class JointHistory {
  sequence = 0;
  tabs = new Set();
}

export class TabHistory {
  entries = [];
  index = -1;
  #joint;
  #expected = null;

  constructor(joint) {
    this.#joint = joint;
    joint.tabs.add(this);
  }

  close() { this.#joint.tabs.delete(this); }
  forgetExpected() { this.#expected = null; }
  get canBack() { return this.index > 0; }
  get canForward() { return this.index < this.entries.length - 1; }

  /** True when `key` is another entry of this tab than the one it should show. */
  isElsewhere(key) {
    const at = key === null ? -1 : this.entries.findIndex((entry) => entry.key === key);
    return at !== -1 && at !== this.index;
  }

  /** The tab now shows `url`. `key` is navigation.currentEntry.key, or null without the Navigation API. */
  commit(key, url) {
    if (this.#expected !== null) {
      // Our own replacement (see plan): the browser reused the key of the page we left.
      for (const entry of this.entries) if (entry.key === key) entry.key = null;
      this.index = this.#expected;
      this.#expected = null;
      Object.assign(this.entries[this.index], { key, url });
      return;
    }
    const known = key === null
      ? (this.entries[this.index]?.url === url ? this.index : -1)
      : this.entries.findIndex((entry) => entry.key === key);
    if (known >= 0) {
      this.index = known;
      this.entries[known].url = url;
      return;
    }
    const initial = this.entries.length === 0; // the first page of a frame adds no step to the browser's history
    this.entries.splice(this.index + 1);
    this.entries.push({ key, url, initial, seq: initial ? this.#joint.sequence : ++this.#joint.sequence });
    if (this.entries.length > MAX_ENTRIES) this.entries.shift();
    this.index = this.entries.length - 1;
  }

  /** How to move by `delta`: `{key}` with the browser's history, `{url}` by loading again, or null. */
  plan(delta, nativeKeys) {
    const target = this.entries[this.index + delta];
    if (!target || delta === 0) return null;
    const oldest = Math.min(target.seq, this.entries[this.index].seq);
    const alone = [...this.#joint.tabs].every((tab) => tab === this
      || tab.entries.every((entry) => entry.initial || entry.seq <= oldest));
    return target.key !== null && nativeKeys.has(target.key) && alone ? { key: target.key, url: target.url } : { url: target.url };
  }

  /** The next commit is the entry `delta` away, loaded in place of the current one. */
  expect(delta) { this.#expected = this.index + delta; }
}
