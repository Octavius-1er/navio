// In-memory stand-in for the Vault class of vault/store.js. No encryption: for screen tests only.
export class FakeError extends Error {
  constructor(code, reason = null) {
    super(code);
    this.code = code;
    this.reason = reason;
  }
}

export class FakeVault {
  ready = Promise.resolve();
  error = null;
  state = 'none';
  master = null;
  entries = [];
  people = [];
  calls = [];
  failNext = null;
  #fns = new Set();
  #seq = 0;

  profiles = {
    list: () => structuredClone(this.#open(this.people)),
    save: async (p) => this.#put(this.people, p, 'profile'),
    remove: async (id) => this.#drop('people', id),
  };

  #open(value) {
    if (this.state !== 'unlocked') throw new FakeError('locked');
    return value;
  }
  #gate(name) {
    this.calls.push(name);
    if (this.failNext) {
      const code = this.failNext;
      this.failNext = null;
      throw new FakeError(code);
    }
  }
  #emit() { for (const fn of this.#fns) fn({ status: this.state }); }
  #put(list, item, kind) {
    this.#gate('save');
    this.#open();
    const old = list.find((x) => x.id === item.id);
    if (item.id && !old) throw new FakeError('not-found', kind);
    if (old && item.updatedAt !== undefined && item.updatedAt !== old.updatedAt) throw new FakeError('conflict', `${kind}-changed`);
    const updatedAt = Math.max(Date.now(), (old?.updatedAt ?? 0) + 1);
    if (old) Object.assign(old, item, { updatedAt });
    else list.push({ ...item, id: `id-${++this.#seq}`, updatedAt });
    this.#emit();
  }
  #drop(key, id) {
    this.#gate('remove');
    this.#open();
    this[key] = this[key].filter((x) => x.id !== id);
    this.#emit();
    return true;
  }
  status() { return this.state; }
  onchange(fn) {
    this.#fns.add(fn);
    return () => this.#fns.delete(fn);
  }
  async create(pw) {
    this.#gate('create');
    if (pw.length < 12) throw new FakeError('weak-password');
    this.master = pw;
    this.state = 'unlocked';
    this.#emit();
  }
  async unlock(pw) {
    this.#gate('unlock');
    if (pw !== this.master) throw new FakeError('wrong-password');
    this.state = 'unlocked';
    this.#emit();
  }
  lock() {
    this.state = 'locked';
    this.#emit();
  }
  list() { return structuredClone(this.#open(this.entries)); }
  async save(entry) { return this.#put(this.entries, { note: '', ...entry }, 'entry'); }
  async remove(id) { return this.#drop('entries', id); }
  async changePassword(old, fresh) {
    this.#gate('changePassword');
    if (old !== this.master) throw new FakeError('wrong-password');
    if (fresh.length < 12) throw new FakeError('weak-password');
    this.master = fresh;
  }
  async exportText(pw) {
    this.#gate('exportText');
    return JSON.stringify({ fake: true, pw: pw.length });
  }
  async importText(text, pw) {
    this.#gate('importText');
    if (pw !== 'mot de passe du fichier') throw new FakeError('wrong-password');
    JSON.parse(text);
    return { added: 2, skipped: 1, conflicts: 0 };
  }
  async destroy() {
    this.#gate('destroy');
    this.state = 'none';
    this.master = null;
    this.entries = [];
    this.people = [];
    this.#emit();
  }
}
