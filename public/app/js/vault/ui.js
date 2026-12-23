// Vault screens: save prompt, vault panel, settings panel.
// `prompt` is the slot under the toolbar; `panel` is the side panel, shared with other modules.
// Text that comes from web pages is untrusted: it only ever goes through textContent or input.value.

import * as store from './store.js';

const MAX_HOST = 260;
const MAX_USERNAME = 320;
const MAX_PASSWORD = 4096;
const MAX_FIELDS = 30;
const MAX_FIELD_NAME = 64;
const MAX_FIELD_VALUE = 500;
const MAX_NOTE = 10_000;
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

const PENDING_MS = 120_000; // a captured password is forgotten after this delay
const ARM_MS = 500; // a bar that has just appeared ignores clicks, so a page cannot bait one
const QUEUE_MAX = 3;
const RATE_WINDOW_MS = 60_000;
const RATE_PER_HOST = 5;
const RATE_TOTAL = 20;
const REFRESH_FAST = 10; // beyond this, a site that keeps changing its own bar is slowed down
const REFRESH_SLOW_MS = 2_000;
const MUTE_MS = 15_000;
const CLIPBOARD_MS = 30_000;
const PAGE_SIZE = 200;

const NEVER_KEY = 'navio.never-save';
const EXPORT_KEY = 'navio.last-export';

/* ---------- Pure helpers (exported for tests) ---------- */

// Control characters and direction overrides could disguise a name or a site.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

export function displayText(value, max = 80) {
  const chars = Array.from(String(value ?? '').slice(0, max * 8).replace(INVISIBLE, ' ').trim());
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
}

// The end of a host name says who owns it, so long names lose their beginning.
export function displayHost(host, max = 60) {
  const text = String(host ?? '').slice(-MAX_HOST).replace(INVISIBLE, '');
  return text.length > max ? '…' + text.slice(-(max - 1)) : text;
}

export function randomIndex(size, fill = (a) => crypto.getRandomValues(a)) {
  const limit = Math.floor(0x100000000 / size) * size;
  const box = new Uint32Array(1);
  do fill(box); while (box[0] >= limit); // reject the uneven tail: no modulo bias
  return box[0] % size;
}

const CLASSES = {
  lower: 'abcdefghijkmnopqrstuvwxyz',
  upper: 'ABCDEFGHJKLMNPQRSTUVWXYZ',
  digits: '23456789',
  symbols: '!#$%&*+-=?@_.:',
};

export function generatePassword({ length = 20, lower = true, upper = true, digits = true, symbols = true } = {}) {
  const sets = Object.entries({ lower, upper, digits, symbols }).filter(([, on]) => on).map(([k]) => CLASSES[k]);
  if (!sets.length) throw new RangeError('no character class');
  const size = Math.min(128, Math.max(8, Math.floor(length) || 20));
  const alphabet = sets.join('');
  for (;;) {
    let out = '';
    for (let i = 0; i < size; i++) out += alphabet[randomIndex(alphabet.length)];
    // Redraw everything rather than force a character in place: every valid password stays equally likely.
    if (sets.every((set) => Array.from(out).some((c) => set.includes(c)))) return out;
  }
}

const SECRET_NAME = /pass|pwd|mdp|secret|token|csrf|captcha|nonce|otp|cvv|cvc|crypto|card|carte|iban|pin\b|verif/i;

function looksLikeCard(value) {
  const digits = value.replace(/[\s-]/g, '');
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
}

// Accepts [{name|label, value}] or {name: value}; keeps short plain text, drops anything that looks secret.
export function cleanFields(raw) {
  let rows = [];
  if (Array.isArray(raw)) rows = raw.slice(0, 200).map((f) => [f?.label || f?.name, f?.value]);
  else if (raw && typeof raw === 'object') rows = Object.entries(raw).slice(0, 200);
  const out = [];
  for (const [name, value] of rows) {
    if (typeof name !== 'string' || typeof value !== 'string') continue;
    const label = displayText(name, MAX_FIELD_NAME);
    const text = value.trim();
    if (!label || !text || text.length > MAX_FIELD_VALUE || SECRET_NAME.test(name.slice(0, 500)) || looksLikeCard(text)) continue;
    out.push({ name: label, value: text });
    if (out.length === MAX_FIELDS) break;
  }
  return out;
}

// The vault stores profile fields as a flat map; the screens use ordered rows.
export const fieldRows = (fields) => (Array.isArray(fields) ? fields
  : Object.entries(fields ?? {}).map(([name, value]) => ({ name, value: String(value ?? '') })));

export function fieldMap(rows) {
  const map = new Map();
  for (const { name, value } of rows) {
    const base = ['__proto__', 'constructor', 'prototype'].includes(name) ? `${name} ` : name;
    let key = base;
    for (let n = 2; map.has(key); n++) key = `${base} (${n})`;
    map.set(key, value);
  }
  return Object.fromEntries(map);
}

export function sameSite(a, b) {
  const strip = (h) => String(h ?? '').toLowerCase().replace(/^www\./, '');
  return Boolean(a) && strip(a) === strip(b);
}

// Remembers a dismissed login without keeping its password: a seeded 32-bit hash cannot be turned back into it.
const PRINT_SEED = crypto.getRandomValues(new Uint32Array(1))[0];
function fingerprint(...parts) {
  let hash = PRINT_SEED;
  for (const char of JSON.stringify(parts)) hash = Math.imul(hash ^ char.codePointAt(0), 0x01000193) >>> 0;
  return hash;
}

const plainWord = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').trim().toUpperCase();

export function parseSite(text) {
  const value = String(text ?? '').trim();
  if (!value) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    return /^https?:$/.test(url.protocol) && url.host ? url.host : null;
  } catch {
    return null;
  }
}

/* ---------- Small DOM helpers ---------- */

let nextId = 0;
const uid = () => `nv-${++nextId}`;

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'value') el.value = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const button = (label, onclick, { kind = '', aria, key, type = 'button' } = {}) =>
  h('button', { type, class: `nv-btn ${kind && `nv-btn-${kind}`}`.trim(), 'aria-label': aria, 'data-nv-key': key, onclick }, label);

const untrusted = (text, cls = '') => h('bdi', { class: `nv-untrusted ${cls}`.trim() }, text);

// Attributes that ask the host browser and its extensions to leave a field alone. They are requests, not guarantees.
const PRIVATE_FIELD = {
  autocomplete: 'off', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false',
  'data-1p-ignore': 'true', 'data-lpignore': 'true', 'data-bwignore': 'true', 'data-form-type': 'other',
};

function field(label, control, hint) {
  const id = uid();
  control.id = id;
  const hintEl = hint ? h('p', { class: 'nv-hint', id: `${id}-hint` }, hint) : null;
  if (hintEl) control.setAttribute('aria-describedby', hintEl.id);
  return h('div', { class: 'nv-field' }, h('label', { for: id }, label), control.nvWrap ?? control, hintEl);
}

function passwordInput({ value = '', name, required = true, maxlength = MAX_PASSWORD } = {}) {
  const input = h('input', { type: 'password', class: 'nv-input', name, required, maxlength, value, ...PRIVATE_FIELD });
  const toggle = button('Afficher', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Masquer' : 'Afficher';
    toggle.setAttribute('aria-pressed', String(show));
  }, { kind: 'quiet', aria: 'Afficher ou masquer la saisie' });
  toggle.setAttribute('aria-pressed', 'false');
  input.nvWrap = h('div', { class: 'nv-input-row' }, input, toggle);
  return input;
}

class FieldError extends Error {
  constructor(message, input) {
    super(message);
    this.input = input;
    this.shown = true;
  }
}

const MESSAGES = {
  'wrong-password': 'Mot de passe incorrect.',
  'weak-password': 'Ce mot de passe est trop facile à deviner. Il faut au moins 12 caractères, sans suite ni mot de passe courant.',
  corrupt: 'Les données sont abîmées ou ne viennent pas de Navio. Rien n’a été modifié.',
  'unsupported-version': 'Ces données viennent d’une version plus récente de Navio. Rechargez Navio, puis réessayez.',
  'too-large': 'C’est trop volumineux pour le coffre.',
  'invalid-input': 'Une des valeurs saisies n’est pas acceptée par le coffre.',
  'not-found': 'Le coffre n’existe plus dans ce navigateur.',
  locked: 'Le coffre s’est verrouillé. Déverrouillez-le, puis réessayez.',
  'storage-unavailable': 'Ce navigateur refuse l’accès au stockage. En navigation privée ou si le disque est plein, le coffre ne peut pas fonctionner.',
  conflict: 'Le coffre a été modifié dans un autre onglet. Vérifiez son contenu, puis réessayez.',
};
const LOCKED_WHILE_EDITING = 'Le coffre s’est verrouillé. La saisie en cours n’a pas été enregistrée.';
const REASONS = {
  'not-found entry': 'Cette entrée a été supprimée dans une autre fenêtre de Navio.',
  'not-found profile': 'Ce profil a été supprimé dans une autre fenêtre de Navio.',
  'conflict entry-changed': 'Cette entrée a été modifiée dans une autre fenêtre de Navio. Rien n’a été enregistré.',
  'conflict profile-changed': 'Ce profil a été modifié dans une autre fenêtre de Navio. Rien n’a été enregistré.',
  'conflict exists': 'Un coffre existe déjà dans ce navigateur. Fermez cette fenêtre de saisie, puis déverrouillez-le.',
  'conflict busy': 'Le coffre est occupé par une autre fenêtre de Navio. Réessayez dans un instant.',
};
const messageFor = (err) => (err?.shown ? err.message : REASONS[`${err?.code} ${err?.reason}`] ?? MESSAGES[err?.code] ?? 'Une erreur inattendue s’est produite. Rien n’a été confirmé.');

/* ---------- Mount ---------- */

export function mountVault({ vault, bus, panel, prompt, safeMode = null }) {
  const cleanups = [];
  const listen = (target, name, fn) => {
    target.addEventListener(name, fn);
    cleanups.push(() => target.removeEventListener(name, fn));
  };
  const subscribe = (name, fn) => {
    const handler = (arg) => fn(arg instanceof Event ? arg.detail ?? {} : arg ?? {});
    const off = bus.on(name, handler);
    if (typeof off === 'function') cleanups.push(off);
  };
  const toast = (message) => bus.emit('toast', { message });
  async function status() {
    await vault.ready;
    const state = await vault.status();
    // A refused storage must not look like "no vault yet".
    if (state === 'none' && vault.error) throw Object.assign(new Error(vault.error), { code: vault.error });
    return state;
  }

  let currentHost = '';
  let disposed = false;

  /* ----- "Never" list and small preferences ----- */

  function readNever() {
    try {
      const list = JSON.parse(localStorage.getItem(NEVER_KEY) ?? '[]');
      return Array.isArray(list) ? list.filter((x) => typeof x === 'string').slice(0, 1000) : [];
    } catch {
      return [];
    }
  }
  function writeNever(list) {
    try {
      localStorage.setItem(NEVER_KEY, JSON.stringify(list.slice(-1000)));
      return true;
    } catch {
      return false;
    }
  }

  /* ----- Clipboard ----- */

  let clipTimer = 0;
  let clipRetry = null;
  function forgetClipboard() {
    clearTimeout(clipTimer);
    if (clipRetry) window.removeEventListener('focus', clipRetry);
    clipRetry = null;
  }
  async function clearClipboard(retry) {
    forgetClipboard();
    try {
      await navigator.clipboard.writeText('');
      toast('Presse-papiers vidé.');
    } catch {
      if (retry) {
        // Browsers refuse while their window is in the background: try once more when it comes back.
        clipRetry = () => clearClipboard(false);
        window.addEventListener('focus', clipRetry, { once: true });
      } else {
        toast('Navio n’a pas pu vider le presse-papiers. Copiez un autre texte pour remplacer le mot de passe.');
      }
    }
  }
  async function copy(text, what, secret) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      toast('Ce navigateur a refusé la copie. Affichez la valeur et copiez-la à la main.');
      return;
    }
    forgetClipboard();
    if (secret) {
      clipTimer = setTimeout(() => clearClipboard(true), CLIPBOARD_MS);
      toast(`${what} copié. Navio essaiera de vider le presse-papiers dans 30 secondes, si le navigateur l’accepte.`);
    } else {
      toast(`${what} copié.`);
    }
  }
  cleanups.push(forgetClipboard);

  /* ----- Dialogs. Native modal dialogs make the rest of the page, web content included, inert. ----- */

  const dialogs = new Set();

  function syncPrompt() {
    prompt.hidden = prompt.childElementCount === 0;
  }

  function showDialog({ title, body, submit = 'Valider', cancel = 'Annuler', danger = false, needsVault = false, needsRecord = false, onSubmit, wide = false }) {
    return new Promise((resolve) => {
      const titleId = uid();
      const error = h('p', { class: 'nv-error', role: 'alert' });
      const submitBtn = button(submit, null, { kind: danger ? 'danger' : 'primary', type: 'submit' });
      const cancelBtn = button(cancel, () => finish(null));
      const form = h('form', { class: 'nv-form', autocomplete: 'off', novalidate: true },
        h('h2', { id: titleId, class: 'nv-title' }, title), body, error,
        h('div', { class: 'nv-actions' }, cancelBtn, submitBtn));
      const dlg = h('dialog', { class: `nv-root nv-dialog${wide ? ' nv-dialog-wide' : ''}`, 'aria-labelledby': titleId }, form);
      const opener = document.activeElement;
      const entry = { needsVault, needsRecord, close: () => finish(null) };
      let busy = false;
      let done = false;

      function finish(result) {
        if (done || (busy && result === null && dlg.open)) return false;
        done = true;
        for (const input of dlg.querySelectorAll('input, textarea')) if (input.type !== 'checkbox') input.value = '';
        dialogs.delete(entry);
        if (dlg.open) dlg.close();
        dlg.remove();
        syncPrompt();
        if (opener?.isConnected && opener !== document.body) opener.focus();
        resolve(result);
        return true;
      }
      function setBusy(on) {
        busy = on;
        form.setAttribute('aria-busy', String(on));
        submitBtn.setAttribute('aria-disabled', String(on));
        cancelBtn.setAttribute('aria-disabled', String(on));
        submitBtn.textContent = on ? 'Un instant…' : submit;
      }

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (busy) return;
        error.textContent = '';
        for (const el of dlg.querySelectorAll('[aria-invalid]')) el.removeAttribute('aria-invalid');
        const missing = [...form.elements].find((el) => el.willValidate && !el.checkValidity());
        if (missing) {
          missing.setAttribute('aria-invalid', 'true');
          error.textContent = missing.validity.valueMissing ? 'Remplissez ce champ pour continuer.' : missing.validationMessage;
          missing.focus();
          return;
        }
        setBusy(true);
        try {
          const result = await onSubmit({ setSubmit: (label) => { submit = label; } });
          setBusy(false);
          finish(result ?? true);
        } catch (err) {
          setBusy(false);
          if (done) return;
          if (needsVault && err?.code === 'locked') {
            finish(null);
            toast(LOCKED_WHILE_EDITING);
            return;
          }
          error.textContent = messageFor(err);
          const target = err?.input ?? (err?.code === 'wrong-password' ? dlg.querySelector('input[type=password]') : null);
          if (target) {
            target.setAttribute('aria-invalid', 'true');
            target.focus();
            target.select?.();
          }
        }
      });
      dlg.addEventListener('cancel', (e) => {
        e.preventDefault();
        finish(null);
      });
      dlg.addEventListener('close', () => finish(null));
      dlg.addEventListener('keydown', (e) => {
        if (e.key !== 'Tab') return;
        const items = [...dlg.querySelectorAll('button, input, textarea, select, summary, a[href]')]
          .filter((el) => !el.disabled && el.getClientRects().length);
        const edge = e.shiftKey ? items[0] : items.at(-1);
        if (document.activeElement === edge || !dlg.contains(document.activeElement)) {
          e.preventDefault();
          (e.shiftKey ? items.at(-1) : items[0])?.focus();
        }
      });

      dialogs.add(entry);
      prompt.append(dlg);
      syncPrompt();
      dlg.showModal();
      (dlg.querySelector('[data-nv-focus]') ?? dlg.querySelector('input, textarea') ?? cancelBtn).focus();
    });
  }

  const confirmDialog = (options) => showDialog({ danger: true, ...options });

  function typedConfirm({ word, title, body, submit, onSubmit }) {
    const input = h('input', { type: 'text', class: 'nv-input', required: true, ...PRIVATE_FIELD });
    return confirmDialog({
      title, submit,
      body: [body, field(`Pour confirmer, tapez ${word}`, input)],
      onSubmit: () => {
        if (plainWord(input.value) !== plainWord(word)) throw new FieldError(`Tapez exactement ${word} pour confirmer.`, input);
        return onSubmit();
      },
    });
  }

  /* ----- Master password: always at the very top of the window, over Navio's own bar ----- */

  const antiPhishing = () => h('p', { class: 'nv-notice' },
    'Navio demande ce mot de passe uniquement ici, tout en haut de la fenêtre, par-dessus sa propre barre. Ne le tapez jamais dans une page web.');

  function newPasswordFields({ label, confirmLabel, hint }) {
    const first = passwordInput();
    const second = passwordInput();
    return {
      nodes: [field(label, first, hint), field(confirmLabel, second)],
      read() {
        if (first.value !== second.value) throw new FieldError('Les deux saisies sont différentes.', second);
        return first.value;
      },
    };
  }

  const PHRASE_HINT = 'Au moins 12 caractères. Le plus simple est une phrase de quatre ou cinq mots sans rapport entre eux, que vous n’utilisez nulle part ailleurs.';

  let unlocking = null;
  function ensureUnlocked(reason) {
    unlocking ??= (async () => {
      const state = await status();
      if (state === 'unlocked') return true;
      return Boolean(await (state === 'none' ? createDialog() : unlockDialog(reason)));
    })().finally(() => { unlocking = null; });
    return unlocking;
  }

  function createDialog() {
    const fields = newPasswordFields({ label: 'Mot de passe maître', confirmLabel: 'Confirmez le mot de passe maître', hint: PHRASE_HINT });
    const understood = h('input', { type: 'checkbox', class: 'nv-check' });
    return showDialog({
      title: 'Créez votre mot de passe maître',
      submit: 'Créer le coffre',
      body: [
        h('p', {}, 'Il sert de clé : vos mots de passe sont chiffrés avec lui et gardés dans ce navigateur.'),
        antiPhishing(), fields.nodes,
        h('p', { class: 'nv-warning' }, h('strong', {}, 'Il est impossible de le récupérer. '), 'Si vous l’oubliez, le contenu du coffre est perdu : Navio ne le connaît pas et ne peut pas le réinitialiser.'),
        h('label', { class: 'nv-check-row' }, understood, h('span', {}, 'J’ai compris que ce mot de passe ne peut pas être récupéré')),
        h('p', { class: 'nv-hint' }, 'Si votre navigateur habituel propose de l’enregistrer, refusez.'),
      ],
      onSubmit: async () => {
        const password = fields.read();
        if (!understood.checked) throw new FieldError('Cochez la case pour confirmer que vous avez compris.', understood);
        await vault.create(password);
      },
    });
  }

  function unlockDialog(reason) {
    const input = passwordInput();
    return showDialog({
      title: 'Déverrouillez votre coffre',
      needsRecord: true,
      submit: 'Déverrouiller',
      body: [reason && h('p', {}, reason), antiPhishing(), field('Mot de passe maître', input)],
      onSubmit: async () => {
        await vault.unlock(input.value);
      },
    });
  }

  // Runs an operation that needs an open vault; asks once more if it locked itself in between.
  async function withVault(reason, fn) {
    if (!(await ensureUnlocked(reason))) return null;
    try {
      return await fn();
    } catch (err) {
      if (err?.code !== 'locked' || !(await ensureUnlocked(reason))) throw err;
      return fn();
    }
  }

  /* ----- Save prompt ----- */

  const queue = []; // waiting proposals, one per host
  const seen = []; // recent new proposals, for rate limiting
  const mutes = new Map(); // "host + fingerprint" -> {until, count}
  let active = null;

  function forget(item) {
    clearTimeout(item.timer);
    clearTimeout(item.swap);
    item.dead = true;
    item.password = '';
    item.previous = '';
    item.username = '';
    item.fields = [];
    item.choices = [];
    if (item.next) forget(item.next);
    item.next = null;
  }
  function startTimer(item) {
    clearTimeout(item.timer);
    item.timer = setTimeout(() => {
      if (item === active) {
        closeBar();
        return;
      }
      if (active?.next === item) active.next = null;
      const index = queue.indexOf(item);
      if (index >= 0) queue.splice(index, 1);
      forget(item);
    }, PENDING_MS);
  }
  function forgetCaptured() {
    queue.splice(0).forEach(forget);
    if (active) closeBar();
  }

  const loginKey = (item) => `${item.host} ${fingerprint(item.username, item.password)}`;
  const profileKey = (item) => `${item.host} profile`;
  const isMuted = (key) => (mutes.get(key)?.until ?? 0) > Date.now();
  function mute(key) {
    const count = (mutes.get(key)?.count ?? 0) + 1;
    if (mutes.size > 200) mutes.clear();
    mutes.set(key, { count, until: Date.now() + Math.min(3_600_000, MUTE_MS * 2 ** (count - 1)) });
  }

  function onForm(detail) {
    const { host, fields } = detail;
    const username = detail.username ?? '';
    const password = detail.password ?? '';
    const previous = typeof detail.previousPassword === 'string' && detail.previousPassword.length <= MAX_PASSWORD ? detail.previousPassword : '';
    if (typeof host !== 'string' || !host || host.length > MAX_HOST) return;
    if (typeof username !== 'string' || typeof password !== 'string') return;
    if (password.length > MAX_PASSWORD || username.length > MAX_USERNAME) return;

    // `previous` only serves to find the entry to update: it is never shown, stored or logged.
    const item = { host, username: username.trim(), password, previous, fields: cleanFields(fields), mode: 'login', choices: [null], refreshes: 0 };
    // Without a password this may be a mere search box: only a real form is worth a question.
    if (item.fields.length < (password ? 2 : 3)) item.fields = [];
    if (!password && !item.fields.length) return;
    if (isMuted(password ? loginKey(item) : profileKey(item)) || readNever().some((x) => sameSite(x, host))) return;

    // A new attempt on a site that already has its question replaces it. It is not a new question, so it is not rationed.
    if (active?.host === host) {
      refresh(item);
      return;
    }
    const waiting = queue.findIndex((q) => q.host === host);
    if (waiting >= 0) {
      forget(queue[waiting]);
      queue[waiting] = item;
      startTimer(item);
      return;
    }

    const now = Date.now();
    while (seen.length && now - seen[0].at > RATE_WINDOW_MS) seen.shift();
    if (seen.length >= RATE_TOTAL || seen.filter((x) => x.host === host).length >= RATE_PER_HOST) return;
    if (active && queue.length >= QUEUE_MAX) return;
    seen.push({ host, at: now });
    startTimer(item);
    if (active) queue.push(item);
    else present(item);
  }

  // The bar keeps showing `active` until the swap, so a click always applies to what is on screen.
  function refresh(item) {
    if (active.next) forget(active.next);
    active.next = null;
    if (active.password === item.password && active.username === item.username && active.previous === item.previous) return;
    active.next = item;
    startTimer(item);
    if (active.held || active.swap) return;
    active.refreshes++;
    if (active.refreshes <= REFRESH_FAST) swap();
    else active.swap = setTimeout(swap, REFRESH_SLOW_MS);
  }
  function swap() {
    const old = active;
    if (!old) return;
    old.swap = 0;
    const item = old.next;
    if (!item || old.held) return;
    old.next = null;
    item.refreshes = old.refreshes;
    item.since = old.since;
    forget(old);
    present(item);
  }

  // What can be done with a captured login: null while the vault is closed, {known} when there is nothing to do,
  // or {choices}: entries to update, and null for a new entry. The exact host always comes before its www twin.
  async function plan(item) {
    if ((await status()) !== 'unlocked') return null;
    const host = store.normalizeHost?.(item.host) ?? item.host;
    const all = await vault.list();
    const here = all.filter((e) => e.host === host);
    const twins = all.filter((e) => e.host !== host && sameSite(e.host, host));
    for (const list of [here, twins]) {
      const same = item.username ? list.filter((e) => e.username === item.username) : [];
      const old = item.previous ? (item.username ? same : list).filter((e) => e.password === item.previous) : [];
      const matches = (old.length ? old : same).filter((e) => e.password !== item.password).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      const known = (item.username ? same : list).some((e) => e.password === item.password);
      // The old password points at one precise entry, even if another account already uses the new one.
      if (known && (item.username || !matches.length)) return { known: true };
      if (matches.length) return { choices: list === here ? matches : [null, ...matches] };
    }
    return { choices: [null] };
  }
  const planKey = (choices) => choices.map((e) => e?.id ?? 'new').join(' ');

  async function profileKnown(fields) {
    if ((await status()) !== 'unlocked') return false;
    const wanted = new Set(fields.map((f) => f.value));
    return (await vault.profiles.list()).some((p) => {
      const have = new Set(fieldRows(p.fields).map((f) => f.value));
      return [...wanted].every((v) => have.has(v));
    });
  }

  async function present(item) {
    active = item;
    try {
      if (item.password) {
        const found = await plan(item);
        if (item.dead) return;
        if (found?.known) item.password = item.previous = '';
        else if (found) item.choices = found.choices;
      }
      if (!item.password) {
        const skip = !item.fields.length || isMuted(profileKey(item)) || (await profileKnown(item.fields));
        if (item.dead) return;
        if (skip) {
          closeBar();
          return;
        }
        item.mode = 'profile';
      }
    } catch {
      // The vault cannot be read right now: still offer to save, the error will show if it persists.
    }
    if (!item.dead) renderBar(item);
  }

  let bar = null;
  function closeBar() {
    if (active) forget(active);
    active = null;
    const hadFocus = bar?.contains(document.activeElement);
    bar?.remove();
    bar = null;
    syncPrompt();
    if (hadFocus) document.activeElement?.blur?.();
    const next = queue.shift();
    if (next) present(next);
  }

  function dismiss(item) {
    mute(item.mode === 'profile' ? profileKey(item) : loginKey(item));
    closeBar();
  }

  function renderBar(item) {
    const hadFocus = bar?.contains(document.activeElement);
    bar?.remove();
    const shownAt = performance.now();
    item.since ??= shownAt; // refusing stays possible at once when a site keeps refreshing its bar
    const site = (host = item.host) => untrusted(displayHost(host), 'nv-strong');
    const who = (name = item.username) => (name ? untrusted(displayText(name, 48), 'nv-strong') : 'sans identifiant');
    const error = h('p', { class: 'nv-error', role: 'alert' });
    const armed = (fn, from = shownAt) => () => { if (performance.now() - from >= ARM_MS && !item.held) fn(); };

    const run = async (fn) => {
      item.held = true;
      clearTimeout(item.timer);
      error.textContent = '';
      let next = null;
      try {
        next = await fn();
      } catch (err) {
        error.textContent = messageFor(err);
      }
      item.held = false;
      if (item.dead || disposed) return;
      startTimer(item);
      if (item.next) swap(); // a newer attempt arrived meanwhile
      else next?.();
    };

    const [only] = item.choices;
    const picker = item.mode === 'login' && item.choices.length > 1
      ? h('select', { class: 'nv-input' }, item.choices.map((e, i) => h('option', { value: String(i) }, choiceLabel(item, e)))) : null;
    const kind = item.mode === 'profile' ? 'profile' : picker ? 'choose' : only ? 'update' : 'save';
    const text = {
      save: () => ['Enregistrer le mot de passe de ', site(), ' ? Identifiant : ', who()],
      choose: () => ['Enregistrer le mot de passe de ', site(), ' ? Identifiant : ', who(item.username || item.choices.at(-1).username), '.'],
      update: () => ['Mettre à jour le mot de passe de ', who(only.username), ' sur ', site(only.host), ' ?'],
      profile: () => [`Garder aussi les ${item.fields.length} informations remplies sur `, site(), ' dans un profil ?'],
    }[kind]();

    const accept = item.mode === 'profile'
      ? button('Vérifier et enregistrer', armed(() => run(async () => {
        const saved = await withVault('Pour enregistrer ces informations, ouvrez votre coffre.', () =>
          (item.dead ? null : profileDialog({ label: displayHost(item.host, 50), fields: item.fields })));
        return saved ? closeBar : null;
      })), { kind: 'primary' })
      : button(kind === 'update' ? 'Mettre à jour' : 'Enregistrer', armed(() => run(() =>
        withVault('Pour enregistrer ce mot de passe, ouvrez votre coffre.', async () => {
          const found = item.dead ? null : await plan(item);
          if (item.dead) return null; // erased meanwhile
          if (!found) throw Object.assign(new Error('locked'), { code: 'locked' });
          if (found.known) {
            toast('Ce mot de passe est déjà dans le coffre.');
          } else if (planKey(found.choices) !== planKey(item.choices)) {
            // The vault has just been opened, or has changed: show what would be replaced before doing it.
            item.choices = found.choices;
            return () => renderBar(item);
          } else {
            const target = found.choices[picker ? Number(picker.value) : 0];
            await vault.save(target
              ? { ...target, password: item.password }
              : { host: item.host, username: item.username, password: item.password, note: '' });
            toast(target ? 'Mot de passe mis à jour.' : 'Mot de passe enregistré dans le coffre.');
          }
          item.password = item.previous = '';
          return () => present(item);
        }))), { kind: 'primary' });

    const never = button('Jamais pour ce site', armed(() => {
      if (!writeNever([...readNever().filter((x) => x !== item.host), item.host])) toast('Ce choix n’a pas pu être mémorisé.');
      else renderPanel();
      closeBar();
    }, item.since), { kind: 'quiet' });

    bar = h('section', { class: 'nv-root nv-bar', 'aria-label': 'Proposition d’enregistrement' },
      h('p', { class: 'nv-bar-text', role: 'status' }, text),
      picker && h('label', { class: 'nv-bar-choice' }, h('span', {}, 'Où l’enregistrer'), picker),
      h('div', { class: 'nv-bar-actions' }, accept, button('Pas maintenant', armed(() => dismiss(item), item.since)), never),
      error);
    bar.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !item.held) {
        e.stopPropagation();
        dismiss(item);
      }
    });
    prompt.prepend(bar);
    syncPrompt();
    if (hadFocus) accept.focus();
  }

  function choiceLabel(item, entry) {
    const isolate = (text) => `\u2068${text}\u2069`; // an <option> cannot hold a <bdi>
    if (!entry) return `Nouvelle entrée pour ${isolate(displayHost(item.host, 40))}`;
    const note = displayText(entry.note, 24);
    const day = entry.updatedAt ? `, modifiée le ${new Date(entry.updatedAt).toLocaleDateString('fr-FR')}` : '';
    return `Remplacer ${isolate(displayText(entry.username, 32) || 'sans identifiant')} sur ${isolate(displayHost(entry.host, 40))}${note && ` (${isolate(note)})`}${day}`;
  }

  /* ----- Entry and profile editors ----- */

  // Saves an edited element unless it changed or disappeared since it was opened. In that case nothing is written:
  // `show` displays the current version (null: deleted) and the next click is an informed choice.
  function versioned(original, list, save, show) {
    let base = original?.id ? original : null;
    return async (values, { setSubmit }) => {
      const check = async () => {
        const current = (await list()).find((x) => x.id === base.id);
        if (current && current.updatedAt === base.updatedAt) return;
        base = current ?? null; // without an id, the next save adds a new element
        show(base);
        setSubmit(current ? 'Remplacer' : 'Recréer');
        throw new FieldError(current
          ? 'Modifié entre-temps dans une autre fenêtre : rien n’a été enregistré. Comparez avec la version actuelle, puis choisissez.'
          : 'Supprimé entre-temps dans une autre fenêtre : rien n’a été enregistré. « Recréer » l’ajoute de nouveau.');
      };
      if (base) await check();
      try {
        await save({ ...(base ? { id: base.id, updatedAt: base.updatedAt } : {}), ...values });
      } catch (err) {
        if (base && ['conflict', 'not-found'].includes(err?.code) && err.reason !== 'vault') await check();
        throw err;
      }
    };
  }

  // The "current version" box of an editor, empty until it is needed.
  function currentBox() {
    const box = h('div', { class: 'nv-current', hidden: true });
    return {
      box,
      show(rows, reuse) {
        box.hidden = !rows;
        box.replaceChildren(...(rows ? [
          h('p', { class: 'nv-strong' }, 'Version actuelle dans le coffre'),
          h('dl', { class: 'nv-profile' }, rows.map(([name, value]) => h('div', { class: 'nv-current-row' },
            h('dt', {}, untrusted(displayText(name, 40))), h('dd', {}, value instanceof Node ? value : untrusted(displayText(value, 200) || '(vide)'))))),
          button('Reprendre cette version', reuse)] : []));
      },
    };
  }
  function secretText(value) {
    const text = h('bdi', { class: 'nv-untrusted nv-mono' }, '••••••••••');
    const toggle = button('Afficher', () => {
      const show = toggle.textContent === 'Afficher';
      text.textContent = show ? value : '••••••••••';
      toggle.textContent = show ? 'Masquer' : 'Afficher';
    }, { kind: 'quiet', aria: 'Afficher ou masquer le mot de passe actuel' });
    return h('span', {}, text, ' ', toggle);
  }

  function entryDialog(entry) {
    const site = h('input', { type: 'text', class: 'nv-input', required: true, maxlength: 2000, inputmode: 'url', value: entry?.host ?? currentHost, ...PRIVATE_FIELD });
    const username = h('input', { type: 'text', class: 'nv-input', maxlength: MAX_USERNAME, dir: 'auto', value: entry?.username ?? '', ...PRIVATE_FIELD });
    const password = passwordInput({ value: entry?.password ?? '' });
    const note = h('textarea', { class: 'nv-input', rows: 2, maxlength: MAX_NOTE, dir: 'auto', value: entry?.note ?? '', ...PRIVATE_FIELD });
    const { box, show } = currentBox();
    const fill = (e) => {
      site.value = e.host;
      username.value = e.username;
      password.value = e.password;
      note.value = e.note;
    };
    const save = versioned(entry, () => vault.list(), (e) => vault.save(e), (now) =>
      show(now && [['Site', now.host], ['Identifiant', now.username], ['Mot de passe', secretText(now.password)], ['Note', now.note]], () => fill(now)));
    return showDialog({
      title: entry ? 'Modifier l’entrée' : 'Ajouter un mot de passe',
      submit: 'Enregistrer',
      needsVault: true,
      body: [field('Site', site, 'Par exemple exemple.fr'), field('Identifiant ou e-mail', username), field('Mot de passe', password), generator(password), field('Note (facultatif)', note), box],
      onSubmit: async (dialog) => {
        const host = parseSite(site.value);
        if (!host) throw new FieldError('Cette adresse de site n’est pas valide.', site);
        await save({ host, username: username.value.trim(), password: password.value, note: note.value }, dialog);
        toast(entry ? 'Entrée modifiée.' : 'Mot de passe ajouté au coffre.');
      },
    });
  }

  function generator(target) {
    const length = h('input', { type: 'range', class: 'nv-range', min: 12, max: 64, value: 20 });
    length.value = '20';
    const count = h('output', { class: 'nv-count' }, '20');
    length.addEventListener('input', () => { count.textContent = length.value; });
    const boxes = Object.entries({ upper: 'Majuscules', lower: 'Minuscules', digits: 'Chiffres', symbols: 'Symboles' }).map(([key, label]) => {
      const box = h('input', { type: 'checkbox', class: 'nv-check', name: key, checked: true });
      return { key, box, row: h('label', { class: 'nv-check-row' }, box, h('span', {}, label)) };
    });
    const message = h('p', { class: 'nv-hint', role: 'status' });
    const lengthField = field('Longueur', length);
    lengthField.append(count);
    lengthField.classList.add('nv-field-inline');
    return h('details', { class: 'nv-details' }, h('summary', {}, 'Générer un mot de passe'),
      lengthField, h('div', { class: 'nv-checks' }, boxes.map((b) => b.row)),
      button('Générer', () => {
        const options = Object.fromEntries(boxes.map((b) => [b.key, b.box.checked]));
        if (!Object.values(options).some(Boolean)) {
          message.textContent = 'Choisissez au moins un type de caractères.';
          return;
        }
        target.value = generatePassword({ length: Number(length.value), ...options });
        message.textContent = 'Mot de passe généré et placé dans le champ ci-dessus. Il sera gardé quand vous enregistrerez.';
      }), message);
  }

  function profileDialog(profile) {
    const label = h('input', { type: 'text', class: 'nv-input', required: true, maxlength: 80, dir: 'auto', value: profile?.label ?? '', ...PRIVATE_FIELD });
    const list = h('div', { class: 'nv-rows' });
    const addRow = (f = { name: '', value: '' }) => {
      const name = h('input', { type: 'text', class: 'nv-input', 'aria-label': 'Nom de l’information', placeholder: 'Nom', maxlength: MAX_FIELD_NAME, dir: 'auto', value: f.name, ...PRIVATE_FIELD });
      const value = h('input', { type: 'text', class: 'nv-input', 'aria-label': 'Valeur', placeholder: 'Valeur', maxlength: MAX_FIELD_VALUE, dir: 'auto', value: f.value, ...PRIVATE_FIELD });
      const row = h('div', { class: 'nv-row' }, name, value, button('Retirer', () => {
        row.remove();
        addBtn.focus();
      }, { kind: 'quiet', aria: `Retirer ${displayText(f.name, 40) || 'cette ligne'}` }));
      row.nvRead = () => ({ name: name.value.trim(), value: value.value.trim() });
      list.append(row);
      return name;
    };
    const addBtn = button('Ajouter une ligne', () => {
      if (list.childElementCount < MAX_FIELDS) addRow().focus();
    });
    const rows = fieldRows(profile?.fields);
    (rows.length ? rows : ['Nom', 'E-mail', 'Téléphone', 'Adresse'].map((name) => ({ name, value: '' }))).forEach((f) => addRow(f));
    const { box, show } = currentBox();
    const save = versioned(profile, () => vault.profiles.list(), (p) => vault.profiles.save(p), (now) =>
      show(now && [['Nom du profil', now.label], ...fieldRows(now.fields).map((f) => [f.name, f.value])], () => {
        label.value = now.label;
        list.replaceChildren();
        fieldRows(now.fields).forEach((f) => addRow(f));
      }));
    return showDialog({
      title: profile?.id ? 'Modifier le profil' : 'Nouveau profil',
      submit: 'Enregistrer',
      needsVault: true,
      wide: true,
      body: [h('p', { class: 'nv-hint' }, 'Un profil garde des informations à recopier dans les formulaires. Retirez ce que vous ne voulez pas garder.'), field('Nom du profil', label), list, addBtn, box],
      onSubmit: async (dialog) => {
        const fields = [...list.children].map((r) => r.nvRead()).filter((f) => f.value);
        if (!fields.length) throw new FieldError('Remplissez au moins une information.', list.querySelector('input'));
        if (fields.some((f) => !f.name)) throw new FieldError('Donnez un nom à chaque information.', [...list.children].find((r) => r.nvRead().value && !r.nvRead().name).querySelector('input'));
        await save({ label: label.value.trim(), fields: fieldMap(fields) }, dialog);
        toast('Profil enregistré.');
      },
    });
  }

  /* ----- Panels ----- */

  let view = null; // {name, root, content, query, limit, revealed}
  let renderToken = 0;

  async function attempt(fn) {
    try {
      return await fn();
    } catch (err) {
      toast(messageFor(err));
      return null;
    }
  }

  function openPanel(name) {
    if (name !== 'vault' && name !== 'settings') {
      dropView(); // another module owns this panel now
      return;
    }
    const opener = view ? view.opener : document.activeElement;
    dropView();
    const titleId = uid();
    const heading = h('h2', { id: titleId, class: 'nv-title', tabindex: '-1' }, name === 'vault' ? 'Mots de passe' : 'Réglages');
    const content = h('div', { class: 'nv-panel-content' });
    const root = h('section', { class: 'nv-root nv-panel', 'aria-labelledby': titleId },
      h('header', { class: 'nv-panel-head' }, heading, button('Fermer', closePanel, { kind: 'quiet', key: 'close' })), content);
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closePanel();
      }
    });
    view = { name, root, content, opener, query: '', limit: PAGE_SIZE, revealed: new Set() };
    panel.replaceChildren(root);
    panel.hidden = false;
    renderPanel().then(() => { if (view?.root === root) heading.focus(); });
  }

  function dropView() {
    view?.root.remove();
    view = null;
    renderToken++;
  }

  function closePanel() {
    if (!view) return;
    const { name, opener } = view;
    dropView();
    panel.hidden = true;
    bus.emit('panel:closed', { name });
    if (opener?.isConnected) opener.focus();
  }

  async function renderPanel() {
    if (!view) return;
    const token = ++renderToken;
    const target = view;
    let nodes;
    try {
      nodes = await (target.name === 'vault' ? vaultView(target) : settingsView());
    } catch (err) {
      nodes = [h('p', { class: 'nv-error', role: 'alert' }, messageFor(err)), button('Réessayer', renderPanel)];
    }
    if (token !== renderToken || view !== target) return;
    const focusKey = target.content.contains(document.activeElement) ? document.activeElement.dataset.nvKey : null;
    const hadFocus = target.content.contains(document.activeElement);
    const scroll = target.content.scrollTop;
    target.content.replaceChildren(...nodes.flat(Infinity).filter(Boolean));
    target.content.scrollTop = scroll;
    if (hadFocus) {
      const again = focusKey && target.content.querySelector(`[data-nv-key="${CSS.escape(focusKey)}"]`);
      (again || target.root.querySelector('.nv-title')).focus();
    }
  }

  const section = (title, ...children) => {
    const id = uid();
    return h('section', { class: 'nv-section', 'aria-labelledby': id }, h('h3', { id, class: 'nv-subtitle' }, title), children);
  };

  async function closedView(state) {
    const none = state === 'none';
    return [h('div', { class: 'nv-empty' },
      h('p', { class: 'nv-lead' }, none ? 'Vous n’avez pas encore de coffre.' : 'Le coffre est verrouillé.'),
      h('p', {}, none
        ? 'Navio peut garder vos mots de passe, chiffrés, dans ce navigateur. Ils ne sont envoyés à aucun serveur.'
        : 'Déverrouillez-le pour voir vos mots de passe et vos profils.'),
      button(none ? 'Créer le coffre' : 'Déverrouiller', () => attempt(() => ensureUnlocked('')), { kind: 'primary', key: 'open' }),
      h('p', { class: 'nv-hint' }, 'Le mot de passe maître se tape uniquement dans la barre de Navio, tout en haut de la fenêtre, jamais dans une page web.'))];
  }

  async function vaultView(target) {
    const state = await status();
    if (state !== 'unlocked') return closedView(state);
    const [entries, profiles] = await Promise.all([vault.list(), vault.profiles.list()]);
    const results = h('div', { class: 'nv-results' });
    const summary = h('p', { class: 'nv-hint', role: 'status' });
    const search = h('input', { type: 'search', class: 'nv-input', 'data-nv-key': 'search', value: target.query, ...PRIVATE_FIELD });
    const draw = () => {
      const { nodes, count } = entryGroups(target, entries, draw);
      summary.textContent = !entries.length ? '' : count === 1 ? '1 entrée' : `${count} entrées`;
      results.replaceChildren(...nodes);
    };
    search.addEventListener('input', () => {
      target.query = search.value;
      target.limit = PAGE_SIZE;
      draw();
    });
    draw();
    return [
      h('div', { class: 'nv-toolbar' },
        button('Ajouter', () => attempt(() => withVault('', () => entryDialog())), { kind: 'primary', key: 'add' }),
        button('Verrouiller', () => attempt(() => vault.lock()), { key: 'lock' })),
      entries.length ? field('Rechercher', search) : null, summary, results,
      section('Profils',
        h('p', { class: 'nv-hint' }, 'Nom, adresse, e-mail… à recopier dans les formulaires.'),
        profiles.map((p) => profileCard(p)),
        button('Ajouter un profil', () => attempt(() => withVault('', () => profileDialog())), { key: 'add-profile' })),
    ];
  }

  function entryGroups(target, entries, redraw) {
    const words = target.query.toLocaleLowerCase('fr').split(/\s+/).filter(Boolean);
    const matches = entries.filter((e) => {
      const text = `${e.host} ${e.username} ${e.note ?? ''}`.toLocaleLowerCase('fr');
      return words.every((w) => text.includes(w));
    });
    if (!matches.length) {
      return { count: 0, nodes: [h('p', { class: 'nv-lead' }, entries.length ? 'Aucune entrée ne correspond à cette recherche.' : 'Le coffre est vide. Navio vous proposera d’enregistrer un mot de passe quand vous vous connecterez à un site.')] };
    }
    const isCurrent = (host) => sameSite(host, currentHost);
    matches.sort((a, b) => isCurrent(b.host) - isCurrent(a.host) || a.host.localeCompare(b.host) || a.username.localeCompare(b.username));
    const groups = new Map();
    for (const e of matches.slice(0, target.limit)) groups.set(e.host, [...(groups.get(e.host) ?? []), e]);
    const nodes = [...groups].map(([host, list]) => {
      const id = uid();
      return h('section', { class: 'nv-group', 'aria-labelledby': id },
        h('h3', { class: 'nv-group-title', id }, untrusted(displayHost(host)), isCurrent(host) && h('span', { class: 'nv-tag' }, 'Site ouvert')),
        h('ul', { class: 'nv-list' }, list.map((e) => entryItem(target, e, redraw))));
    });
    if (matches.length > target.limit) {
      nodes.push(button(`Afficher plus (${matches.length - target.limit} restantes)`, () => {
        target.limit += PAGE_SIZE;
        redraw();
      }));
    }
    return { nodes, count: matches.length };
  }

  function entryItem(target, entry, redraw) {
    const name = displayText(entry.username, 60) || 'Sans identifiant';
    const of = `pour ${name}, ${displayHost(entry.host, 40)}`;
    const shown = target.revealed.has(entry.id);
    const refocus = (key) => target.content.querySelector(`[data-nv-key="${CSS.escape(key)}"]`)?.focus();
    return h('li', { class: 'nv-entry' },
      h('div', { class: 'nv-entry-text' },
        untrusted(name, 'nv-strong'),
        h('span', { class: 'nv-secret' }, shown ? untrusted(entry.password.slice(0, MAX_PASSWORD), 'nv-mono') : h('span', { 'aria-label': 'Mot de passe masqué', role: 'img' }, '••••••••••')),
        entry.note && untrusted(displayText(entry.note, 200), 'nv-note')),
      h('div', { class: 'nv-entry-actions' },
        button('Copier le mot de passe', () => copy(entry.password, 'Mot de passe', true), { aria: `Copier le mot de passe ${of}`, key: `p-${entry.id}` }),
        entry.username && button('Copier l’identifiant', () => copy(entry.username, 'Identifiant', false), { aria: `Copier l’identifiant ${of}`, key: `u-${entry.id}` })),
      h('div', { class: 'nv-entry-actions nv-quiet-row' },
        button(shown ? 'Masquer' : 'Afficher', () => {
          if (shown) target.revealed.delete(entry.id);
          else target.revealed.add(entry.id);
          redraw();
          refocus(`s-${entry.id}`);
        }, { kind: 'quiet', aria: `${shown ? 'Masquer' : 'Afficher'} le mot de passe ${of}`, key: `s-${entry.id}` }),
        button('Modifier', () => attempt(() => withVault('', () => entryDialog(entry))), { kind: 'quiet', aria: `Modifier l’entrée ${of}`, key: `e-${entry.id}` }),
        button('Supprimer', () => confirmDialog({
          title: 'Supprimer cette entrée ?', submit: 'Supprimer', needsVault: true,
          body: h('p', {}, 'Le mot de passe de ', untrusted(name, 'nv-strong'), ' sur ', untrusted(displayHost(entry.host), 'nv-strong'), ' sera effacé du coffre. C’est définitif.'),
          onSubmit: async () => {
            await vault.remove(entry.id);
            toast('Entrée supprimée.');
          },
        }), { kind: 'quiet-danger', aria: `Supprimer l’entrée ${of}`, key: `d-${entry.id}` })));
  }

  function profileCard(profile) {
    const label = displayText(profile.label, 60) || 'Profil';
    const id = uid();
    return h('section', { class: 'nv-group', 'aria-labelledby': id },
      h('h4', { class: 'nv-group-title', id }, untrusted(label)),
      h('dl', { class: 'nv-profile' }, fieldRows(profile.fields).map((f, i) => h('div', { class: 'nv-profile-row' },
        h('dt', {}, untrusted(displayText(f.name, 40))),
        h('dd', {}, untrusted(displayText(f.value, 120))),
        h('dd', { class: 'nv-profile-copy' }, button('Copier', () => copy(f.value, 'Texte', false), { kind: 'quiet', aria: `Copier ${displayText(f.name, 40)}`, key: `f-${profile.id}-${i}` }))))),
      h('div', { class: 'nv-entry-actions nv-quiet-row' },
        button('Modifier', () => attempt(() => withVault('', () => profileDialog(profile))), { kind: 'quiet', aria: `Modifier le profil ${label}`, key: `pe-${profile.id}` }),
        button('Supprimer', () => confirmDialog({
          title: 'Supprimer ce profil ?', submit: 'Supprimer', needsVault: true,
          body: h('p', {}, 'Le profil ', untrusted(label, 'nv-strong'), ' sera effacé du coffre. C’est définitif.'),
          onSubmit: async () => {
            await vault.profiles.remove(profile.id);
            toast('Profil supprimé.');
          },
        }), { kind: 'quiet-danger', aria: `Supprimer le profil ${label}`, key: `pd-${profile.id}` })));
  }

  /* ----- Settings ----- */

  function changePasswordDialog() {
    const old = passwordInput();
    const fresh = newPasswordFields({ label: 'Nouveau mot de passe maître', confirmLabel: 'Confirmez le nouveau', hint: PHRASE_HINT });
    return showDialog({
      title: 'Changer le mot de passe maître', submit: 'Changer', needsVault: true,
      body: [antiPhishing(), field('Mot de passe maître actuel', old), fresh.nodes,
        h('p', { class: 'nv-warning' }, 'Le nouveau ne peut pas être récupéré non plus. Les fichiers déjà exportés gardent leur ancien mot de passe.')],
      onSubmit: async () => {
        await vault.changePassword(old.value, fresh.read());
        toast('Mot de passe maître changé.');
      },
    });
  }

  function exportDialog() {
    const fields = newPasswordFields({
      label: 'Mot de passe du fichier', confirmLabel: 'Confirmez le mot de passe du fichier',
      hint: 'Il sera demandé pour importer le fichier. Il peut être différent du mot de passe maître. Une phrase longue protège mieux.',
    });
    return showDialog({
      title: 'Exporter le coffre', submit: 'Exporter', needsVault: true,
      body: [h('p', {}, 'Navio crée un fichier chiffré avec vos mots de passe et vos profils.'), antiPhishing(), fields.nodes,
        h('p', { class: 'nv-warning' }, 'Sans ce mot de passe, le fichier est inutilisable.')],
      onSubmit: async () => {
        const text = await vault.exportText(fields.read());
        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        const day = new Date().toISOString().slice(0, 10);
        h('a', { href: url, download: `navio-coffre-${day}.json` }).click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        try { localStorage.setItem(EXPORT_KEY, String(Date.now())); } catch { /* only a reminder */ }
        toast('Fichier créé. Vérifiez qu’il est bien dans vos téléchargements.');
        renderPanel();
      },
    });
  }

  async function importFile(file) {
    if (file.size > MAX_IMPORT_BYTES) {
      toast(MESSAGES['too-large']);
      return;
    }
    const text = await file.text();
    const input = passwordInput();
    await showDialog({
      title: 'Importer un coffre', submit: 'Importer',
      body: [h('p', {}, 'Fichier : ', untrusted(displayText(file.name, 60), 'nv-strong')), antiPhishing(), field('Mot de passe du fichier', input)],
      onSubmit: async () => {
        const { added = 0, skipped = 0, conflicts = 0 } = (await vault.importText(text, input.value)) ?? {};
        toast([`Import terminé : ${added} ajout${added > 1 ? 's' : ''}`, `${skipped} déjà présent${skipped > 1 ? 's' : ''}`,
          conflicts && `${conflicts} en double, gardé${conflicts > 1 ? 's' : ''} à côté des vôtres`].filter(Boolean).join(', ') + '.');
      },
    });
  }

  async function eraseAllDialog() {
    const erased = await typedConfirm({
      word: 'EFFACER', title: 'Tout effacer dans Navio ?', submit: 'Tout effacer',
      body: [h('p', {}, 'Navio va effacer de ce navigateur :'),
        h('ul', { class: 'nv-bullets' }, ['les mots de passe et les profils du coffre', 'l’historique, les favoris, les raccourcis et les onglets ouverts', 'les cookies et connexions des sites ouverts dans Navio'].map((t) => h('li', {}, t))),
        h('p', { class: 'nv-warning' }, h('strong', {}, 'C’est définitif. '), 'Les fichiers que vous avez exportés ne sont pas touchés.')],
      onSubmit: async () => {
        await vault.destroy();
      },
    });
    // Sent once the dialog is closed: the interface then shows its own progress and result.
    if (erased) bus.emit('data:clear-all', {});
  }

  function forgetLocal() {
    forgetCaptured();
    mutes.clear();
    try {
      localStorage.removeItem(NEVER_KEY);
      localStorage.removeItem(EXPORT_KEY);
    } catch { /* storage refused: nothing was kept there either */ }
  }

  async function storageStatus() {
    try {
      return (await navigator.storage.persisted()) ? 'kept' : 'evictable';
    } catch {
      return 'unknown';
    }
  }

  function safeModeRow() {
    const hint = uid();
    const box = h('input', { type: 'checkbox', class: 'nv-check', name: 'safe-mode', checked: safeMode.get(), 'aria-describedby': hint });
    box.addEventListener('change', () => {
      safeMode.set(box.checked);
      toast(`Mode sécurisé ${box.checked ? 'activé' : 'désactivé'}. Rechargez les pages déjà ouvertes.`);
    });
    return [
      h('label', { class: 'nv-check-row' }, box, h('span', {}, 'Filtrer les contenus pour adultes')),
      h('p', { class: 'nv-hint', id: hint }, 'Verrouille le filtre strict de DuckDuckGo, Google, Bing et Brave Search, et le mode restreint de YouTube, qui masque aussi les commentaires. Qwant et les autres sites ne sont pas filtrés, et aucun filtre n’arrête tout.'),
    ];
  }

  async function settingsView() {
    const state = await status();
    const storage = await storageStatus();
    const never = readNever();
    let last = 0;
    try { last = Number(localStorage.getItem(EXPORT_KEY)) || 0; } catch { /* no reminder date */ }

    const picker = h('input', { type: 'file', class: 'nv-file', accept: '.json,application/json', 'aria-label': 'Fichier à importer', tabindex: '-1', hidden: true });
    picker.addEventListener('change', () => {
      const [file] = picker.files;
      picker.value = '';
      if (file) attempt(() => importFile(file));
    });
    const doc = (href, label) => h('li', {}, h('a', { href, target: '_blank', rel: 'noopener' }, label));

    return [
      safeMode && section('Mode sécurisé', safeModeRow()),
      section('Coffre',
        h('p', {}, { none: 'Aucun coffre n’existe dans ce navigateur.', locked: 'Le coffre est verrouillé.', unlocked: 'Le coffre est ouvert.' }[state]),
        h('p', { class: 'nv-hint' }, autoLockText()),
        h('div', { class: 'nv-toolbar' },
          state === 'none' && button('Créer le coffre', () => attempt(() => ensureUnlocked('')), { kind: 'primary', key: 'open' }),
          state === 'locked' && button('Déverrouiller', () => attempt(() => ensureUnlocked('')), { kind: 'primary', key: 'open' }),
          state === 'unlocked' && button('Verrouiller', () => attempt(() => vault.lock()), { key: 'open' }),
          state !== 'none' && button('Changer le mot de passe maître', () => attempt(() => withVault('Pour changer le mot de passe maître, ouvrez d’abord votre coffre.', changePasswordDialog)), { key: 'change' }))),
      section('Sauvegarde',
        h('p', {}, {
          kept: 'Ce navigateur a accepté de conserver les données de Navio. Elles disparaissent quand même si vous effacez les données du site.',
          evictable: 'Ce navigateur peut supprimer les données de Navio s’il manque de place ou si vous ne venez plus.',
          unknown: 'Navio ne peut pas savoir si ce navigateur conservera ses données.',
        }[storage]),
        h('p', { class: 'nv-notice' }, 'Exportez régulièrement votre coffre : il n’existe aucune copie ailleurs. ',
          last ? `Dernier export depuis ce navigateur : ${new Date(last).toLocaleDateString('fr-FR', { dateStyle: 'long' })}.` : 'Aucun export depuis ce navigateur.'),
        h('div', { class: 'nv-toolbar' },
          state !== 'none' && button('Exporter', () => attempt(() => withVault('Pour exporter, ouvrez votre coffre.', exportDialog)), { key: 'export' }),
          button('Importer', () => attempt(async () => {
            if (await ensureUnlocked('Pour importer un fichier, ouvrez d’abord votre coffre.')) picker.click();
          }), { key: 'import' }), picker,
          storage === 'evictable' && button('Demander la conservation', () => attempt(async () => {
            const ok = await navigator.storage.persist();
            toast(ok ? 'Le navigateur conservera les données de Navio.' : 'Le navigateur a refusé. Exportez votre coffre régulièrement.');
            renderPanel();
          }), { key: 'persist' }))),
      section('Sites jamais enregistrés',
        never.length
          ? h('ul', { class: 'nv-list' }, never.map((host) => h('li', { class: 'nv-entry nv-entry-line' }, untrusted(displayHost(host)),
            button('Retirer', () => {
              writeNever(readNever().filter((x) => x !== host));
              renderPanel();
            }, { kind: 'quiet', aria: `Proposer de nouveau pour ${displayHost(host)}`, key: `n-${host}` }))))
          : h('p', { class: 'nv-hint' }, 'Aucun site. Cette liste se remplit avec « Jamais pour ce site ».')),
      section('Effacer',
        state !== 'none' && [h('p', { class: 'nv-hint' }, 'Détruire le coffre efface les mots de passe et les profils, même si vous avez oublié le mot de passe maître.'),
          button('Détruire le coffre', () => typedConfirm({
            word: 'DÉTRUIRE', title: 'Détruire le coffre ?', submit: 'Détruire le coffre',
            body: h('p', { class: 'nv-warning' }, h('strong', {}, 'C’est définitif. '), 'Tous les mots de passe et profils de ce navigateur seront perdus, sauf ceux d’un fichier exporté.'),
            onSubmit: async () => {
              await vault.destroy();
              toast('Coffre détruit.');
            },
          }), { kind: 'quiet-danger', key: 'destroy' })],
        h('p', { class: 'nv-hint' }, '« Tout effacer » retire en plus l’historique, les favoris, les onglets et les connexions aux sites.'),
        button('Tout effacer', eraseAllDialog, { kind: 'danger', key: 'erase' })),
      section('À propos', h('ul', { class: 'nv-links' },
        doc('/pages/aide.html', 'Aide'), doc('/pages/confidentialite.html', 'Confidentialité'), doc('/pages/conditions.html', 'Conditions d’utilisation'),
        doc('/pages/mentions-legales.html', 'Mentions légales'), doc('/pages/signaler.html', 'Signaler un problème'))),
    ];
  }

  function autoLockText() {
    const minutes = Math.round(Number(store.IDLE_LOCK_MS) / 60_000);
    return minutes > 0
      ? `Il se verrouille tout seul après ${minutes} minute${minutes > 1 ? 's' : ''} sans action dans la barre ou les panneaux de Navio, et quand vous fermez ou rechargez Navio. Ce que vous faites dans une page web ne compte pas.`
      : 'Il se verrouille tout seul après un moment sans action dans Navio, et quand vous fermez ou rechargez Navio.';
  }

  /* ----- Wiring ----- */

  subscribe('form:submitted', onForm);
  subscribe('panel:open', ({ name }) => openPanel(name));
  subscribe('data:clear-all', () => { // also sent by the interface's own menu
    forgetLocal();
    renderPanel();
  });
  subscribe('tab:changed', ({ host }) => {
    const next = typeof host === 'string' ? host : '';
    if (next === currentHost) return;
    currentHost = next;
    if (view?.name === 'vault') renderPanel();
  });
  let existed = false;
  const noteState = (state) => {
    if (state === 'none' && existed) {
      // The vault was erased, here or in another window: nothing captured before may survive it.
      forgetCaptured();
      for (const d of [...dialogs]) if (d.needsRecord) d.close();
    }
    existed = state !== 'none';
  };
  status().then(noteState, () => {});
  const offChange = vault.onchange(async () => {
    if (disposed) return;
    let state = 'locked';
    try {
      state = await status();
      noteState(state);
    } catch { /* storage refused: treated as closed, not as erased */ }
    if (state !== 'unlocked') {
      view?.revealed.clear();
      const interrupted = [...dialogs].filter((d) => d.needsVault && d.close());
      if (interrupted.length) toast(LOCKED_WHILE_EDITING);
    }
    renderPanel();
  });
  if (typeof offChange === 'function') cleanups.push(offChange);
  // Leaving the page must not keep a captured password in a cached copy of it.
  listen(window, 'pagehide', forgetCaptured);
  // "Tout effacer" in another window when no vault exists: the interface removes its saved tabs.
  listen(window, 'storage', (e) => {
    if (e.key === null || (e.key === 'navio.tabs' && e.newValue === null)) forgetCaptured();
  });
  syncPrompt();

  return {
    destroy() {
      disposed = true;
      forgetCaptured();
      for (const d of [...dialogs]) d.close();
      dropView();
      cleanups.splice(0).forEach((fn) => fn());
    },
  };
}
