// Finds what the user typed when a form is sent, so that the app can offer to remember it.
// Reads only the tab's top document. Never: card data, one-time codes, hidden fields, files.
// When a value is ambiguous it is left out: a missed offer costs less than a stored card or code.
import { sameOwner } from "./hosts.js";

const MAX_VALUE = 500;
const MAX_FIELDS = 20;
const SAME_SUBMISSION = 8000;
const FIRST_STEP_LIFE = 300_000;

const TEXT_TYPES = new Set(["text", "email", "tel", "url", "number", ""]);

// All patterns below are tested on the output of `plain`: no accents, words separated by spaces.
const CARD = /\bcards? ?(num|no\b|holder|name|code|exp|sec|data)|\b(credit|debit|payment|bank) ?card|\bcc ?(num|name|exp|csc|cvc|cvv|no\b)|\bcvv|\bcvc|\bcsc\b|cryptogramme|carte ?(bancaire|bleue|de credit)|(numero|titulaire|nom) ?(de |sur )?(la )?carte|1234 1234|(?<!\/ ?)\bm ?m ?\/ ?(a ?a|y ?y)/i;
const FORBIDDEN = new RegExp([
  "card", "carte", "\\bcc\\b", "cvv", "cvc", "\\bcsc\\b", "crypto(gram|visuel)", "\\bpan\\b", "iban", "\\bbic\\b", "expir", "\\bexp (date|month|year|mois|annee)",
  "\\botp\\b", "one ?time", "\\b2 ?fa\\b", "\\bmfa\\b", "totp", "\\bpin\\b", "captcha", "passcode", "\\btoken\\b", "chiffres?\\b", "\\bdigits?\\b",
  "\\bssn\\b", "\\bnss\\b", "social security", "securite sociale", "passport", "passeport", "account number", "numero de compte", "honeypot", "leave (this|it) (field )?(empty|blank)",
].join("|"), "i");
const CODE = /\bcodes?\b|\b(sms|verif\w*|auth|login|access|confirm\w*)codes?\b/i;
const HARMLESS_CODE = /\bcode ?(postal|client|utilisateur|pays)|\b(zip|post|postal|country|user|client) ?code/i;
const PASSWORD_NAME = /pass(word|wd|phrase)|\bpass\b|\bpwd\b|mot ?de ?passe|\bmdp\b/i;
const NOT_A_PASSWORD = /\bhint\b|indice|question|e ?mail|courriel/i;
const OLD = /current|actuel|ancien|\bold\b|existing|previous|precedent/i;
const NEW = /\bnew\b|nouveau|nouvel|confirm|repeat|repet|re ?type|re ?enter|again|encore/i;
const STRICT_USER_NAME = /user|login|identifi|\bident\b|account|compte|pseudo|membre|member|client|matricule|abonne\b/i;
const USER_NAME = new RegExp(`${STRICT_USER_NAME.source}|e ?mail|\\bmail\\b|courriel|phone|\\btel`, "i");
const NEWSLETTER = /news ?letter|subscribe|abonnez|s'abonner|infolettre|lettre d'info|mailing/i;
const SIGN_IN = /connexion|connect|\blog ?[io]n|sign ?in|identifi/i;
const FIRST_STEP = /continu|suivant|\bnext\b/i;
const SEND_BUTTON = /connexion|connect|\blog ?[io]n|sign ?(in|up)|identifi(er|ez)|inscri|creer|register|create|submit|envoyer|valider|continu|suivant|\bnext\b|entrer|\benter\b|\bjoin\b|rejoindre|enregistrer|\bsave\b|\bok\b|\bgo\b|anmelden|iniciar|accedi/i;
const OTHER_BUTTON = /oubli|forgot|\bshow\b|\bhide\b|afficher|masquer|\bvoir\b|\bview\b|reveal|annul|cancel|fermer|\bclose\b|effacer|\bclear\b|^reset( form)?\b(?! (my |your )?pass)|retour|\bback\b|gener|\baide\b|\bhelp\b|copier|\bcopy\b|renvoyer|resend|google|apple|facebook|microsoft|github/i;

/** Names of the autofill standard, kept as the keys of `fields`. */
const AUTOFILL = ["name", "given-name", "family-name", "email", "tel", "street-address", "address-line1", "address-line2",
  "postal-code", "address-level2", "address-level1", "country-name", "country", "organization"];
const GUESSES = [
  ["email", /e ?mail|\bmail\b|courriel/i],
  ["tel", /phone|\btel\b|mobile|portable/i],
  ["given-name", /first ?name|given ?name|\bfname\b|prenom/i],
  ["family-name", /last ?name|family ?name|\blname\b|surname|nom ?de ?famille/i],
  ["postal-code", /postal|\bzip\b|post ?code|\bcp\b/i],
  ["address-level2", /\bcity\b|\btown\b|\bville\b/i],
  ["country-name", /country|\bpays\b/i],
  ["address-line2", /address ?(line)? ?2|complement/i],
  ["street-address", /address|adresse|street|\brue\b/i],
  ["name", /full ?name|\bname\b|\bnom\b/i],
];

/** user_firstName2 -> "user first Name 2" */
const plain = (text) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[’`]/g, "'")
  .replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([a-z])(\d)/gi, "$1 $2").replace(/[-_.:[\]\s]+/g, " ").trim();

function describe(input) {
  const labels = [...(input.labels ?? [])].map((label) => label.textContent).join(" ");
  return plain([input.name, input.id, input.placeholder, input.getAttribute("aria-label"), labels.slice(0, 200)].filter(Boolean).join(" "));
}
const tokens = (input) => (input.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);

// ---- values that are never kept

/** A payment card number, whatever the field is called. */
export function looksLikeCard(value) {
  const digits = value.replace(/[\s.-]/g, "");
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  [...digits].reverse().forEach((digit, i) => { const n = digit * (i % 2 ? 2 : 1); sum += n > 9 ? n - 9 : n; });
  return sum % 10 === 0;
}
const isExpiry = (value) => /^\s*(0?[1-9]|1[0-2])\s*[/.-]\s*(\d{2}|20\d{2})\s*$/.test(value);
const isShortNumber = (value) => /^\d{1,8}$/.test(value.replace(/[\s.-]/g, ""));

/** `items`: every text field with a value, in order. True: nothing of the form may be read. */
export function looksLikeCardForm(items) {
  if (items.some(({ auto, text, value }) => auto.some((token) => token.startsWith("cc-")) || CARD.test(text) || looksLikeCard(value))) return true;
  // A number split over several boxes.
  const boxes = items.map(({ value }) => (/^\d{3,6}$/.test(value.trim()) ? value.trim() : null));
  for (let i = 0; i < boxes.length; i++) {
    for (let size = 3; size <= 5 && i + size <= boxes.length; size++) {
      const part = boxes.slice(i, i + size);
      if (!part.includes(null) && looksLikeCard(part.join(""))) return true;
    }
  }
  // An expiry date next to a security code or to a long number, mistyped perhaps.
  const digits = items.map(({ value }) => value.replace(/[\s.-]/g, ""));
  return items.some(({ value }) => isExpiry(value)) && digits.some((value) => /^(\d{3,4}|\d{12,19})$/.test(value));
}

// ---- fields

/** False for what a person cannot see, such as the decoys that catch robots. */
function visible(input) {
  const shown = input.checkVisibility ? input.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : input.getClientRects().length > 0;
  if (!shown || input.closest("[aria-hidden=true]")) return false;
  const win = input.ownerDocument.defaultView, box = input.getBoundingClientRect();
  if (box.width <= 1 || box.height <= 1) return false;
  let { right, bottom } = box;
  for (let parent = input.parentElement, level = 0; parent; parent = parent.parentElement, level++) {
    // A field scrolled out of view is still a real one: compare with the start of the content.
    right += Math.abs(parent.scrollLeft);
    bottom += parent.scrollTop;
    const size = parent.getBoundingClientRect();
    if (level < 4 && (size.width <= 1 || size.height <= 1) && win.getComputedStyle(parent).overflow !== "visible") return false;
  }
  return right > 0 && bottom > 0;
}

/** Elements under `root` whose name matches, in order, open shadow trees included. */
function deep(root, names) {
  const found = [];
  const walk = (node) => {
    for (const child of node.children ?? []) {
      if (names.test(child.localName)) found.push(child);
      if (child.shadowRoot) walk(child.shadowRoot);
      walk(child);
    }
  };
  walk(root);
  return found;
}

const INPUTS = /^(input|select)$/i;
const isForm = (node) => /^form$/i.test(node.localName);
// Read through the prototype: a field named "elements" hides the property of the form.
const elementsOf = (form) => Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get.call(form);

/** The fields of `root`. For a form: also those linked with form="id", and not those linked to another form. */
function inputsOf(root) {
  const inside = deep(root, INPUTS);
  if (!isForm(root)) return inside;
  const own = inside.filter((input) => !input.form || input.form === root);
  const linked = [...elementsOf(root)].filter((input) => INPUTS.test(input.localName) && !own.includes(input));
  return linked.length ? [...own, ...linked].sort((a, b) => (a.compareDocumentPosition(b) & 4 ? -1 : 1)) : own;
}

/** Fields that were typed as passwords, even if the page shows them as text since. */
const typedAsPassword = new WeakSet();
const isPassword = (input) => input.type === "password" || typedAsPassword.has(input)
  || /(current|new)-password/.test(input.getAttribute("autocomplete") ?? "");

/** The field with its value and meaning, or null if it is empty or of a kind that is never read. */
function look(input) {
  const select = /^select$/i.test(input.localName), type = select ? "" : (input.type ?? "").toLowerCase();
  if (type !== "password" && !TEXT_TYPES.has(type)) return null; // hidden, file, checkbox, search...
  const value = select ? input.selectedOptions[0]?.text ?? "" : String(input.value ?? "");
  if (value.trim() === "" || value.length > MAX_VALUE) return null;
  return { input, select, type, value, auto: tokens(input), text: describe(input) };
}

function acceptable({ auto, text, value, type, input }) {
  if (auto.includes("one-time-code") || FORBIDDEN.test(text) || isExpiry(value) || !visible(input)) return false;
  // "Mot de passe ou code" may name a real password; any other code may not.
  return !CODE.test(text) || HARMLESS_CODE.test(text) || (type === "password" && PASSWORD_NAME.test(text));
}

/** A password shown as text from the start. */
const namedPassword = ({ text, select, type }) => !select && type === "text" && PASSWORD_NAME.test(text) && !NOT_A_PASSWORD.test(text);

/** `{current, previous?}` among the password fields: a sign-in, a sign-up with a repeat, or a change. */
export function pickPasswords(list) {
  if (list.length < 2) return { current: list[0]?.value ?? "" };
  const useful = !list.every(({ auto }) => auto.includes("current-password")); // some sites mark every field so
  const old = list.filter(({ auto, text }) => (useful && auto.includes("current-password"))
    || (!auto.includes("new-password") && OLD.test(text) && !/\bnew\b|nouveau/i.test(text)));
  const rest = list.filter((item) => !old.includes(item));
  const fresh = rest.filter(({ auto, text }) => auto.includes("new-password") || NEW.test(text));
  const twice = (among) => among.find((item, i) => among.some((other, j) => j > i && other.value === item.value));
  const repeated = twice(rest) ?? twice(list);
  let current, previous;
  if (repeated) {
    current = repeated.value;
    previous = (old.find((item) => item.value !== current) ?? list.find((item) => item.value !== current))?.value;
  } else {
    // The repeat differs: the site will refuse it.
    if (list.length > 2 || fresh.length === 2) return { current: "" };
    const chosen = old.length === 1 ? rest[0] : fresh[0] ?? list[1];
    current = chosen.value;
    previous = list.find((item) => item !== chosen).value;
  }
  return previous ? { current, previous } : { current };
}

function nameOf({ auto, text, type, value }) {
  const name = AUTOFILL.find((token) => auto.includes(token)) ?? GUESSES.find(([, pattern]) => pattern.test(text))?.[0]
    ?? (type === "email" ? "email" : type === "tel" ? "tel" : null);
  if (NEWSLETTER.test(text) || (name === "email" && !value.includes("@"))) return null;
  if (name === "name" && !auto.includes("name") && STRICT_USER_NAME.test(text)) return null; // "user name"
  return isShortNumber(value) && !["postal-code", "tel"].includes(name) ? null : name;
}

/**
 * What `root` (a form, or the block that holds a password) contains: `{username, password, previousPassword?, fields, single}`.
 * `single`: the only field filled in. Null when nothing may be read because it looks like a card form.
 */
export function readForm(root) {
  const all = inputsOf(root).map(look).filter(Boolean);
  if (looksLikeCardForm(all)) return null;
  const items = all.filter(acceptable);
  const secrets = items.filter((item) => isPassword(item.input) || namedPassword(item));
  // A short number is a code or a PIN: never kept.
  const { current, previous } = pickPasswords(secrets.filter(({ value }) => !isShortNumber(value)));

  const others = items.filter((item) => !secrets.includes(item)), fields = {};
  for (const item of others) {
    const name = nameOf(item);
    if (name && !(name in fields) && Object.keys(fields).length < MAX_FIELDS) fields[name] = item.value.trim();
  }
  const texts = others.filter(({ select, value, auto, text }) => !select && !NEWSLETTER.test(text)
    && (!isShortNumber(value) || auto.includes("username") || STRICT_USER_NAME.test(text)));
  const before = secrets.length ? texts.filter((item) => items.indexOf(item) < items.indexOf(secrets[0])) : texts;
  const named = (list) => list.find(({ auto }) => auto.includes("username"))
    ?? list.find(({ auto, type }) => auto.includes("email") || type === "email") ?? list.find(({ text }) => USER_NAME.test(text));
  const username = (named(before) ?? named(texts) ?? (secrets.length ? before.at(-1) : null))?.value.trim() ?? "";
  const typed = items.filter(({ select }) => !select);
  return {
    username, password: current, ...(previous ? { previousPassword: previous } : {}), fields,
    single: typed.length === 1 && !secrets.length ? typed[0] : null,
  };
}

const buttonText = (button) => plain([button.textContent, /^input$/i.test(button.localName) ? button.value : "", button.getAttribute("aria-label"), button.title]
  .filter((part) => typeof part === "string").join(" ").slice(0, 200));
const isButton = (node) => /^button$/i.test(node.localName) || node.getAttribute("role") === "button"
  || (/^input$/i.test(node.localName) && /^(button|submit|image)$/.test(node.type));

/** The first step of a sign-in asks only for a name. So does a newsletter form, which must not be remembered. */
function isFirstStep(root, item) {
  if (deep(root, /^textarea$/i).length) return false;
  const buttons = deep(root, /./).filter(isButton).map(buttonText);
  const context = plain([root.getAttribute?.("id"), root.getAttribute?.("name"), root.getAttribute?.("class"), ...buttons].filter(Boolean).join(" "));
  if (NEWSLETTER.test(`${context} ${item.text}`)) return false;
  return item.auto.includes("username") || STRICT_USER_NAME.test(item.text) || FIRST_STEP.test(context)
    || SIGN_IN.test(`${context} ${plain(root.ownerDocument.title)}`);
}

/** The form of `node`, or without a form the smallest block around it that holds a password. */
function groupOf(node) {
  if (node.form) return node.form;
  let alone = null; // a block with the password and nothing else, if no larger one has a name too
  for (let current = node, level = 0; current && level < 12; level++, current = current.parentElement ?? current.getRootNode().host ?? null) {
    const form = current.closest?.("form");
    if (form) return form;
    if (current !== node) {
      const inputs = inputsOf(current);
      if (inputs.some((input) => isPassword(input) && input.value)) {
        if (inputs.length > 1) return current;
        alone ??= current;
      }
    }
  }
  return alone;
}

/** Does a click on this button send what was typed? */
function sends(button) {
  const text = buttonText(button), names = `${text} ${plain(`${button.id} ${button.name ?? ""}`)}`;
  if (OTHER_BUTTON.test(names)) return false;
  if ((/^(submit|image)$/.test(button.type) && button.form) || SEND_BUTTON.test(names)) return true;
  if (!text || !isButton(button)) return false;
  // Any other wording ("→", another language): the last button after the password.
  const group = groupOf(button);
  if (!group) return false;
  const nodes = deep(group, /./), secret = nodes.findIndex((node) => INPUTS.test(node.localName) && isPassword(node));
  const last = nodes.findLast((node) => isButton(node) && buttonText(node) && !OTHER_BUTTON.test(buttonText(node)));
  return last === button && secret !== -1 && secret < nodes.indexOf(button);
}

/**
 * Calls `onSubmit({username, password, previousPassword?, fields})` once per submission of a form of `win`.
 * `memory` ({host()}) lives as long as the tab: sign-ins in two steps ask for the name on one page and the password on the next.
 */
export function watchForms(win, listen, onSubmit, memory) {
  let last = null; // the last message: {text, secret, at}
  let typedAt = -Infinity;

  const send = (root, passwordOnly = false) => {
    const data = readForm(root);
    if (!data) return;
    const { single, ...message } = data, now = Date.now();
    if (!message.password) {
      if (single && message.username && isFirstStep(root, single)) Object.assign(memory, { username: message.username, at: now, on: memory.host() });
      // The first step of a sign-in, or a newsletter box: nothing worth an offer.
      if (passwordOnly || Object.values(message.fields).every((value) => value === message.username)) return;
    } else if (!message.username && memory.username && now - memory.at < FIRST_STEP_LIFE && sameOwner(memory.on, memory.host())) {
      message.username = memory.username;
    }
    const text = JSON.stringify(message);
    if (last && now - last.at < SAME_SUBMISSION) {
      if (text === last.text) return;
      // Same submission, but the page has replaced the password (often by an encrypted one): the user typed nothing since.
      if (message.password && last.secret && typedAt < last.at) return;
    }
    last = { text, secret: Boolean(message.password), at: now };
    onSubmit(message);
  };
  // Read in the capture phase: the page has not emptied the fields yet.
  const guarded = (fn) => (e) => { try { fn(e); } catch (error) { console.warn("Navio: form not read", error?.name); } };

  listen(win, "input", guarded((e) => {
    if (!e.isTrusted) return;
    typedAt = Date.now();
    const input = e.composedPath()[0];
    if (input?.type === "password") typedAsPassword.add(input);
  }));
  listen(win, "submit", guarded((e) => send(e.composedPath()[0])));

  // Sites that use fetch may never send a "submit" event. Only groups with a password are reported here.
  const sendGroup = (node, submits) => {
    const group = groupOf(node);
    if (!group) return;
    if (submits && isForm(group) && !group.noValidate && !group.matches(":valid")) return; // the browser will refuse it
    send(group, true);
  };
  listen(win, "click", guarded((e) => {
    if (!e.isTrusted || e.button !== 0) return;
    const button = e.composedPath().find((node) => node.nodeType === 1 && node.matches("button, input[type=submit], input[type=image], input[type=button], [role=button], a"));
    if (button && !button.disabled && sends(button)) sendGroup(button, /^(submit|image)$/.test(button.type));
  }));
  listen(win, "keydown", guarded((e) => {
    if (!e.isTrusted || e.key !== "Enter" || e.repeat || e.isComposing) return;
    const field = e.composedPath()[0];
    if (field?.nodeType === 1 && /^input$/i.test(field.localName)) sendGroup(field, true);
  }));
}
