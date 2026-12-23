import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { contactLink } from '../../public/app/pages/contact.js';
import {
  cleanFields, displayHost, displayText, fieldMap, fieldRows, generatePassword, parseSite, randomIndex, sameSite,
} from '../../public/app/js/vault/ui.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.join(here, '../../public/app');
const PORT = Number(process.env.VAULT_UI_PORT ?? 4500);
const BASE = `http://localhost:${PORT}`;
const SHOTS = process.env.VAULT_UI_SHOTS; // folder for screenshots, optional
const MASTER = 'cheval pile agrafe lune';
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'none'; base-uri 'none'";
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

let server;
let browser;
let config = {}; // what /config.json answers

before(async () => {
  server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, BASE);
    if (pathname === '/config.json') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(config));
      return;
    }
    const [root, rel] = pathname.startsWith('/__test/') ? [here, pathname.slice(8)] : [appDir, pathname.slice(1)];
    const file = path.join(root, path.normalize(`/${rel}`));
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'content-security-policy': CSP });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(PORT, '127.0.0.1', resolve));
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  if (SHOTS) await mkdir(SHOTS, { recursive: true });
});
after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});

async function open(t, { query = '', state, clock = true, ...options } = {}) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, locale: 'fr-FR', permissions: ['clipboard-read', 'clipboard-write'], ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const problems = [];
  page.on('pageerror', (e) => problems.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !/favicon/.test(m.location().url) && problems.push(m.text()));
  if (clock) await page.clock.install();
  await page.goto(`${BASE}/__test/harness.html${query}`);
  await page.waitForFunction(() => window.t);
  // From here on time only moves when a test says so: a loaded machine cannot change the outcome.
  if (clock) await page.clock.pauseAt(Date.now() + 60_000);
  if (state) await page.evaluate(([s, master]) => Object.assign(window.t.vault, { state: s, master }), [state, MASTER]);
  t.after(async () => {
    await context.close();
    assert.deepEqual(problems, []);
  });
  return page;
}
const emit = (page, name, detail) => page.evaluate(([n, d]) => window.t.bus.emit(n, d), [name, detail]);
const submitted = (page, detail) => emit(page, 'form:submitted', detail);
const entries = (page) => page.evaluate(() => window.t.vault.entries);
const toasts = (page) => page.evaluate(() => window.t.log.filter((l) => l.name === 'toast').map((l) => l.detail.message));
const bar = (page) => page.locator('.nv-bar');
const btn = (scope, name) => scope.getByRole('button', { name, exact: true });
const arm = (page) => page.clock.runFor(600);
const seed = (page, list) => page.evaluate((l) => window.t.vault.entries.push(...l), list);
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
async function noOverflow(page) {
  const wide = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.nv-panel-content, .nv-dialog, .nv-bar')]
    .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className || el.tagName));
  assert.deepEqual(wide, []);
}

/* ---------- Pure functions ---------- */

test('randomIndex rejects the uneven tail', () => {
  const draws = [0xffffffff, 0xfffffffa, 7];
  assert.equal(randomIndex(10, (box) => { box[0] = draws.shift(); }), 7);
  assert.equal(draws.length, 0);
});

test('generated passwords have the right length, classes and spread', () => {
  const counts = new Map();
  for (let i = 0; i < 4000; i++) {
    const p = generatePassword({ length: 20, symbols: false, upper: false, digits: false });
    for (const c of p) counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  assert.equal(counts.size, 25);
  const expected = 80000 / 25;
  for (const n of counts.values()) assert.ok(Math.abs(n - expected) < expected * 0.15, `${n}`);
  for (let i = 0; i < 200; i++) assert.match(generatePassword({ length: 12 }), /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^\w]|.*_).{12}$/);
  assert.throws(() => generatePassword({ lower: false, upper: false, digits: false, symbols: false }));
});

test('text and hosts from pages are cut and cleaned', () => {
  assert.equal(displayText('a\u202Eb\u0000c'), 'a b c');
  assert.equal([...displayText('é'.repeat(5000), 80)].length, 80);
  assert.ok(displayHost(`${'banque.fr.'.repeat(20)}pirate.example`).endsWith('pirate.example'));
  assert.equal(displayHost(`${'a'.repeat(200)}.example`).length, 60);
});

test('form fields: secrets, cards, odd types and floods are dropped', () => {
  assert.deepEqual(cleanFields({ email: 'a@b.fr', password2: 'x', cvv: '123', num: '4111 1111 1111 1111', n: 4, vide: ' ' }), [{ name: 'email', value: 'a@b.fr' }]);
  assert.deepEqual(cleanFields([{ name: 'ville', value: 'Lyon' }, null, { name: 'x' }]), [{ name: 'ville', value: 'Lyon' }]);
  assert.equal(cleanFields(Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`f${i}`, 'v']))).length, 30);
  assert.deepEqual(cleanFields('texte'), []);
});

test('profile rows survive the flat map, duplicates and reserved names included', () => {
  const map = fieldMap([{ name: 'Nom', value: 'A' }, { name: 'Nom', value: 'B' }, { name: '__proto__', value: 'C' }]);
  assert.deepEqual(fieldRows(map).map((r) => r.value), ['A', 'B', 'C']);
  assert.equal(Object.getPrototypeOf(map), Object.prototype);
});

test('sites are parsed and compared strictly', () => {
  assert.equal(parseSite('https://www.exemple.fr/x?y'), 'www.exemple.fr');
  assert.equal(parseSite('exemple.fr'), 'exemple.fr');
  for (const bad of ['', 'javascript:alert(1)', 'ftp://a.fr', 'a b']) assert.equal(parseSite(bad), null);
  assert.ok(sameSite('www.exemple.fr', 'exemple.fr'));
  assert.ok(!sameSite('a.github.io', 'b.github.io'));
  assert.ok(!sameSite('', ''));
});

/* ---------- Save prompt ---------- */

test('first save creates the master password, then stores the entry', async (t) => {
  const page = await open(t);
  await emit(page, 'tab:changed', { tabId: '1', url: 'https://exemple.fr/', host: 'exemple.fr' });
  await submitted(page, { host: 'exemple.fr', username: 'camille', password: 'S3cret-visible?', fields: null });
  await bar(page).waitFor();
  assert.match(await bar(page).innerText(), /exemple\.fr/);
  assert.match(await bar(page).innerText(), /camille/);
  assert.ok(!(await page.content()).includes('S3cret-visible?'));
  await shot(page, 'desktop-light-save-bar');
  await btn(bar(page), 'Enregistrer').click(); // too early: ignored
  assert.equal(await page.locator('dialog').count(), 0);
  await arm(page);
  // The user has moved on: the prompt keeps its site.
  await emit(page, 'tab:changed', { tabId: '1', url: 'https://autre.fr/', host: 'autre.fr' });
  await btn(bar(page), 'Enregistrer').click();
  const dlg = page.locator('dialog');
  await dlg.waitFor();
  assert.equal((await dlg.boundingBox()).y, 0);
  assert.match(await dlg.innerText(), /impossible de le récupérer/);
  assert.match(await dlg.innerText(), /jamais dans une page web/);
  await shot(page, 'desktop-light-create');
  const [first, second] = [dlg.getByLabel('Mot de passe maître', { exact: true }), dlg.getByLabel('Confirmez le mot de passe maître')];
  assert.equal(await first.getAttribute('autocomplete'), 'off');
  await first.fill('court');
  await second.fill('autre');
  await btn(dlg, 'Créer le coffre').click();
  assert.match(await dlg.innerText(), /différentes/);
  await second.fill('court');
  await btn(dlg, 'Créer le coffre').click();
  assert.match(await dlg.innerText(), /Cochez la case/);
  await dlg.getByRole('checkbox').check();
  await btn(dlg, 'Créer le coffre').click();
  assert.match(await dlg.innerText(), /12 caractères/);
  await first.fill(MASTER);
  await second.fill(MASTER);
  await second.press('Enter');
  await dlg.waitFor({ state: 'detached' });
  await bar(page).waitFor({ state: 'detached' });
  const [saved] = await entries(page);
  assert.deepEqual([saved.host, saved.username, saved.password], ['exemple.fr', 'camille', 'S3cret-visible?']);
});

test('update: asks before replacing, also when the vault was locked', async (t) => {
  const page = await open(t, { state: 'locked' });
  await seed(page, [{ id: 'a', host: 'exemple.fr', username: 'camille', password: 'ancien', note: 'garde' }]);
  await submitted(page, { host: 'exemple.fr', username: 'camille', password: 'nouveau' });
  await arm(page);
  await btn(bar(page), 'Enregistrer').click();
  const dlg = page.locator('dialog');
  await dlg.getByLabel('Mot de passe maître', { exact: true }).fill('faux');
  await page.keyboard.press('Enter');
  await dlg.getByText('Mot de passe incorrect.').waitFor();
  await dlg.getByLabel('Mot de passe maître', { exact: true }).fill(MASTER);
  await page.keyboard.press('Enter');
  await btn(bar(page), 'Mettre à jour').waitFor();
  assert.equal((await entries(page))[0].password, 'ancien');
  await arm(page);
  await btn(bar(page), 'Mettre à jour').click();
  await bar(page).waitFor({ state: 'detached' });
  const list = await entries(page);
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].password, list[0].note], ['nouveau', 'garde']);
  // Same password again: nothing to ask.
  await submitted(page, { host: 'exemple.fr', username: 'camille', password: 'nouveau' });
  await page.clock.runFor(100);
  assert.equal(await bar(page).count(), 0);
});

test('a failed save keeps the bar and says why', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await submitted(page, { host: 'exemple.fr', username: 'a', password: 'b' });
  await arm(page);
  await page.evaluate(() => { window.t.vault.failNext = 'storage-unavailable'; });
  await btn(bar(page), 'Enregistrer').click();
  await bar(page).getByText(/refuse l’accès au stockage/).waitFor();
  assert.equal((await entries(page)).length, 0);
  await btn(bar(page), 'Enregistrer').click();
  await bar(page).waitFor({ state: 'detached' });
  assert.equal((await entries(page)).length, 1);
});

test('dismiss, never and timeout close the bar', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await submitted(page, { host: 'a.fr', username: 'u', password: 'p' });
  await arm(page);
  await btn(bar(page), 'Pas maintenant').click();
  assert.equal(await bar(page).count(), 0);
  await submitted(page, { host: 'a.fr', username: 'u', password: 'p' }); // same login: muted for a moment
  assert.equal(await bar(page).count(), 0);
  await submitted(page, { host: 'a.fr', username: 'u', password: 'p2' }); // the right password, typed next
  await bar(page).waitFor();
  await arm(page);
  await btn(bar(page), 'Pas maintenant').click();
  await page.clock.runFor(16_000);
  await submitted(page, { host: 'a.fr', username: 'u', password: 'p' });
  await bar(page).waitFor();
  await arm(page);
  await btn(bar(page), 'Pas maintenant').click();
  await submitted(page, { host: 'b.fr', username: 'u', password: 'p' });
  await arm(page);
  await btn(bar(page), 'Jamais pour ce site').click();
  await page.clock.runFor(120_000);
  await submitted(page, { host: 'b.fr', username: 'u', password: 'p' });
  assert.equal(await bar(page).count(), 0);
  await submitted(page, { host: 'c.fr', username: 'u', password: 'p' });
  await bar(page).waitFor();
  await page.clock.runFor(121_000);
  assert.equal(await bar(page).count(), 0);
  await emit(page, 'panel:open', { name: 'settings' });
  await btn(page, 'Proposer de nouveau pour b.fr').click();
  await page.getByText('Aucun site. Cette liste').waitFor();
});

test('floods: one bar, a short queue, no replacement by another site', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await submitted(page, { host: 'vrai.fr', username: 'moi', password: 'p' });
  await page.evaluate(() => {
    for (let i = 0; i < 3000; i++) window.t.bus.emit('form:submitted', { host: `pirate${i % 40}.fr`, username: `x${i}`, password: 'p'.repeat(i % 5000) });
    for (const bad of [{}, { host: 5 }, { host: 'a.fr', password: {} }, { host: 'a.fr', username: [], password: 'p' }]) window.t.bus.emit('form:submitted', bad);
  });
  assert.equal(await bar(page).count(), 1);
  assert.match(await bar(page).innerText(), /vrai\.fr/);
  let shown = 0;
  while (await bar(page).count()) {
    shown++;
    await arm(page);
    await btn(bar(page), 'Pas maintenant').click();
    assert.ok(shown < 10);
  }
  assert.equal(shown, 4); // the real one and at most three waiting
});

test('other form fields are proposed as a separate profile', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await submitted(page, { host: 'boutique.fr', username: 'u', password: 'p', fields: { Nom: 'Dupont', Ville: 'Lyon', cvv: '123' } });
  await arm(page);
  await btn(bar(page), 'Enregistrer').click();
  await bar(page).getByText(/2 informations/).waitFor();
  await arm(page);
  await btn(bar(page), 'Vérifier et enregistrer').click();
  const dlg = page.locator('dialog');
  await btn(dlg, 'Retirer Ville').click();
  await btn(dlg, 'Enregistrer').click();
  await bar(page).waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => window.t.vault.people.map((p) => p.fields)), [{ Nom: 'Dupont' }]);
  await submitted(page, { host: 'recherche.fr', username: '', password: '', fields: { q: 'chats' } });
  assert.equal(await bar(page).count(), 0);
});

const vaultList = (page) => entries(page).then((l) => l.map((e) => `${e.host}/${e.username}=${e.password}`).sort());
const quiet = async (page, detail) => { // nothing to ask
  await submitted(page, detail);
  await page.clock.runFor(100);
  assert.equal(await bar(page).count(), 0);
};

test('www and bare host: the exact host is used, its twin is never replaced silently', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await seed(page, [{ id: 'a', host: 'd.test', username: 'bob', password: 'nu', note: '', updatedAt: 5 }, { id: 'b', host: 'www.d.test', username: 'bob', password: 'www', note: '', updatedAt: 4 }]);
  await quiet(page, { host: 'www.d.test', username: 'bob', password: 'www' });
  await submitted(page, { host: 'www.d.test', username: 'bob', password: 'www2' });
  assert.match(await bar(page).innerText(), /bob sur www\.d\.test/);
  await arm(page);
  await btn(bar(page), 'Mettre à jour').click();
  await bar(page).waitFor({ state: 'detached' });
  assert.deepEqual(await vaultList(page), ['d.test/bob=nu', 'www.d.test/bob=www2']);
  // Only the twin exists: a new entry by default, the twin only if chosen by name.
  await seed(page, [{ id: 'c', host: 'www.e.test', username: 'eva', password: 'un', note: '', updatedAt: 0 }]);
  await submitted(page, { host: 'e.test', username: 'eva', password: 'deux' });
  const options = await bar(page).getByLabel('Où l’enregistrer').locator('option').allInnerTexts();
  assert.equal(options.length, 2);
  assert.match(options[0], /Nouvelle entrée pour .*e\.test/);
  assert.match(options[1], /Remplacer .*eva.* sur .*www\.e\.test/);
  assert.doesNotMatch(options[1], /1970|modifiée/);
  await noOverflow(page);
  await shot(page, 'desktop-light-twin-choice');
  await arm(page);
  await btn(bar(page), 'Enregistrer').click();
  await bar(page).waitFor({ state: 'detached' });
  assert.ok((await vaultList(page)).includes('www.e.test/eva=un') && (await vaultList(page)).includes('e.test/eva=deux'));
});

test('more than five attempts in a minute: the last password is the one saved', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  for (let i = 1; i <= 8; i++) await submitted(page, { host: 'a.test', username: 'bob', password: `essai${i}` });
  await arm(page);
  await btn(bar(page), 'Enregistrer').click();
  await bar(page).waitFor({ state: 'detached' });
  assert.deepEqual(await vaultList(page), ['a.test/bob=essai8']);
});

test('an attempt made while the unlock dialog is open is not lost', async (t) => {
  const page = await open(t, { state: 'locked' });
  await submitted(page, { host: 'a.test', username: 'bob', password: 'un' });
  await arm(page);
  await btn(bar(page), 'Enregistrer').click();
  await page.locator('dialog').waitFor();
  await submitted(page, { host: 'a.test', username: 'bob', password: 'deux' });
  await page.locator('dialog input').fill(MASTER);
  await page.keyboard.press('Enter');
  await btn(bar(page), 'Mettre à jour').waitFor();
  await arm(page);
  await btn(bar(page), 'Mettre à jour').click();
  await bar(page).waitFor({ state: 'detached' });
  assert.deepEqual(await vaultList(page), ['a.test/bob=deux']);
});

test('a site refreshing its own bar without end can still be refused', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await submitted(page, { host: 'a.test', username: 'bob', password: 'x' });
  await arm(page);
  await page.evaluate(() => { for (let i = 0; i < 2000; i++) window.t.bus.emit('form:submitted', { host: 'a.test', username: `u${i}`, password: 'y' }); });
  await btn(bar(page), 'Pas maintenant').click();
  assert.equal(await bar(page).count(), 0);
});

test('password change: the old password finds the entry and appears nowhere', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await seed(page, [{ id: 'a', host: 'c.test', username: 'bob', password: 'vieux-secret', note: '', updatedAt: 1 }, { id: 'b', host: 'c.test', username: 'eva', password: 'autre', note: '', updatedAt: 2 }]);
  await submitted(page, { host: 'c.test', username: '', password: 'autre', previousPassword: 'vieux-secret' });
  assert.match(await bar(page).innerText(), /bob sur c\.test/);
  assert.ok(!(await page.content()).includes('vieux-secret'));
  await arm(page);
  await btn(bar(page), 'Mettre à jour').click();
  await bar(page).waitFor({ state: 'detached' });
  assert.deepEqual(await vaultList(page), ['c.test/bob=autre', 'c.test/eva=autre']);
  assert.ok(!JSON.stringify(await page.evaluate(() => [window.t.vault.entries, window.t.log.filter((l) => l.name === 'toast'), { ...localStorage }])).includes('vieux-secret'));
  // Unknown old password: a new entry, as before.
  await submitted(page, { host: 'c.test', username: '', password: 'zzz', previousPassword: 'inconnu' });
  assert.match(await bar(page).innerText(), /sans identifiant/);
});

test('two entries with the same username: all passwords are compared, then the user chooses', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await seed(page, [{ id: 'a', host: 'e.test', username: 'bob', password: 'un', note: 'perso', updatedAt: 1 }, { id: 'b', host: 'e.test', username: 'bob', password: 'deux', note: 'travail', updatedAt: 2 }]);
  await quiet(page, { host: 'e.test', username: 'bob', password: 'un' });
  await quiet(page, { host: 'e.test', username: 'bob', password: 'deux' });
  await submitted(page, { host: 'e.test', username: 'bob', password: 'trois' });
  const picker = bar(page).getByLabel('Où l’enregistrer');
  assert.match((await picker.locator('option').allInnerTexts())[1], /perso/);
  await picker.selectOption('1');
  await arm(page);
  await btn(bar(page), 'Enregistrer').click();
  await bar(page).waitFor({ state: 'detached' });
  assert.deepEqual(await vaultList(page), ['e.test/bob=deux', 'e.test/bob=trois']);
});

test('a vault erased elsewhere closes the bar and forgets what was captured', async (t) => {
  const page = await open(t, { state: 'locked' });
  await page.evaluate(() => window.t.vault.lock()); // the screens learn that a vault exists
  await submitted(page, { host: 'a.test', username: 'bob', password: 'p' });
  await arm(page);
  await btn(bar(page), 'Enregistrer').click();
  await page.locator('dialog').waitFor();
  await page.evaluate(() => window.t.vault.destroy());
  await page.locator('dialog').waitFor({ state: 'detached' });
  assert.equal(await bar(page).count(), 0);
  await submitted(page, { host: 'b.test', username: 'bob', password: 'p' });
  await bar(page).waitFor();
  await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'navio.tabs', newValue: null })));
  assert.equal(await bar(page).count(), 0);
  assert.equal((await entries(page)).length, 0);
});

/* ---------- Panel ---------- */

const SEED = [
  { id: 'a', host: 'zoo.fr', username: 'camille', password: 'pw-zoo', note: '' },
  { id: 'b', host: 'banque.fr', username: 'c.dupont', password: 'pw-banque', note: 'compte joint' },
  { id: 'c', host: 'banque.fr', username: 'pro', password: 'pw-pro', note: '' },
];

test('panel: order, search, reveal, copy with delayed clearing, delete, lock', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await seed(page, SEED);
  await emit(page, 'tab:changed', { tabId: '1', url: 'https://www.zoo.fr/', host: 'www.zoo.fr' });
  await page.locator('#opener').click();
  const panel = page.locator('#panel');
  await panel.getByText('3 entrées').waitFor();
  assert.match(await panel.locator('.nv-results h3').first().innerText(), /zoo\.fr[\s\S]*Site ouvert/);
  assert.ok(!(await page.content()).includes('pw-zoo'));
  await shot(page, 'desktop-light-panel');
  await panel.getByRole('button', { name: /^Afficher le mot de passe pour camille/ }).click();
  await panel.getByText('pw-zoo').waitFor();
  assert.match(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), /^Masquer le mot de passe pour camille/);
  await panel.getByLabel('Rechercher').fill('JOINT');
  assert.equal(await panel.locator('.nv-entry').count(), 1);
  await panel.getByRole('button', { name: /^Copier le mot de passe pour c\.dupont/ }).click();
  await page.waitForFunction(() => window.t.log.some((l) => /30 secondes/.test(l.detail.message)));
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'pw-banque');
  await page.clock.runFor(31_000);
  await page.waitForFunction(() => window.t.log.some((l) => l.detail.message === 'Presse-papiers vidé.'));
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '');
  await panel.getByRole('button', { name: /^Supprimer l’entrée pour c\.dupont/ }).click();
  await btn(page.locator('dialog'), 'Annuler').click();
  assert.equal((await entries(page)).length, 3);
  await panel.getByRole('button', { name: /^Supprimer l’entrée pour c\.dupont/ }).click();
  await btn(page.locator('dialog'), 'Supprimer').click();
  await panel.getByText('Aucune entrée ne correspond').waitFor();
  assert.equal((await entries(page)).length, 2);
  await btn(panel, 'Verrouiller').click();
  await panel.getByText('Le coffre est verrouillé.').waitFor();
  assert.ok(!(await page.content()).includes('pw-zoo'));
  await page.keyboard.press('Escape');
  assert.ok(await panel.isHidden());
  assert.equal(await page.evaluate(() => document.activeElement.id), 'opener');
});

test('clipboard refusals are told honestly', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await seed(page, SEED.slice(0, 1));
  await emit(page, 'panel:open', { name: 'vault' });
  const copy = page.getByRole('button', { name: /^Copier le mot de passe/ });
  await copy.click();
  await page.waitForFunction(() => window.t.log.some((l) => /30 secondes/.test(l.detail.message)));
  await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error('non')); });
  await page.clock.runFor(31_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => window.t.log.some((l) => /n’a pas pu vider/.test(l.detail.message)));
  await copy.click();
  await page.waitForFunction(() => window.t.log.some((l) => /refusé la copie/.test(l.detail.message)));
});

test('add with the generator, then edit; locking closes the editor', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await emit(page, 'panel:open', { name: 'vault' });
  await btn(page.locator('#panel'), 'Ajouter').click();
  const dlg = page.locator('dialog');
  await dlg.getByLabel('Site').fill('javascript:alert(1)');
  await dlg.getByText('Générer un mot de passe').click();
  await btn(dlg, 'Générer').click();
  await shot(page, 'desktop-light-entry');
  await btn(dlg, 'Enregistrer').click();
  await dlg.getByText('n’est pas valide').waitFor();
  await dlg.getByLabel('Site').fill('https://exemple.fr/connexion');
  await btn(dlg, 'Enregistrer').click();
  await dlg.waitFor({ state: 'detached' });
  const [saved] = await entries(page);
  assert.equal(saved.host, 'exemple.fr');
  assert.equal(saved.password.length, 20);
  await page.getByRole('button', { name: /^Modifier l’entrée/ }).click();
  await dlg.getByLabel('Identifiant ou e-mail').fill('léa');
  await btn(dlg, 'Enregistrer').click();
  await dlg.waitFor({ state: 'detached' });
  assert.equal((await entries(page))[0].username, 'léa');
  await page.getByRole('button', { name: /^Modifier l’entrée/ }).click();
  await dlg.waitFor();
  await page.evaluate(() => window.t.vault.lock());
  await dlg.waitFor({ state: 'detached' });
  assert.ok((await toasts(page)).some((m) => /n’a pas été enregistrée/.test(m)));
});

test('an entry changed or deleted elsewhere is shown before anything is written', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await seed(page, [{ id: 'a', host: 'a.test', username: 'bob', password: 'un', note: '', updatedAt: 10 }]);
  await emit(page, 'panel:open', { name: 'vault' });
  const dlg = page.locator('dialog');
  await page.getByRole('button', { name: /^Modifier l’entrée/ }).click();
  await page.evaluate(() => window.t.vault.save({ id: 'a', password: 'ailleurs' }));
  await dlg.getByLabel('Identifiant ou e-mail').fill('robert');
  await btn(dlg, 'Enregistrer').click();
  await dlg.getByText('Version actuelle dans le coffre').waitFor();
  assert.deepEqual(await vaultList(page), ['a.test/bob=ailleurs']);
  await noOverflow(page);
  await shot(page, 'desktop-light-stale-entry');
  await btn(dlg, 'Reprendre cette version').click();
  assert.equal(await dlg.getByLabel('Mot de passe', { exact: true }).inputValue(), 'ailleurs');
  await dlg.getByLabel('Identifiant ou e-mail').fill('robert');
  await btn(dlg, 'Remplacer').click();
  await dlg.waitFor({ state: 'detached' });
  assert.deepEqual(await vaultList(page), ['a.test/robert=ailleurs']);
  await page.getByRole('button', { name: /^Modifier l’entrée/ }).click();
  await page.evaluate(() => window.t.vault.remove('a'));
  await btn(dlg, 'Enregistrer').click();
  await dlg.getByText(/^Supprimé entre-temps/).waitFor();
  assert.deepEqual(await vaultList(page), []);
  await btn(dlg, 'Recréer').click();
  await dlg.waitFor({ state: 'detached' });
  assert.deepEqual(await vaultList(page), ['a.test/robert=ailleurs']);
});

test('the same holds for profiles', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await page.evaluate(() => window.t.vault.people.push({ id: 'p', label: 'Maison', fields: { Ville: 'Lyon' }, updatedAt: 10 }));
  await emit(page, 'panel:open', { name: 'vault' });
  const dlg = page.locator('dialog');
  await btn(page, 'Modifier le profil Maison').click();
  await page.evaluate(() => window.t.vault.profiles.save({ id: 'p', fields: { Ville: 'Nantes' } }));
  await btn(dlg, 'Enregistrer').click();
  await dlg.getByText('Nantes').waitFor();
  const cities = () => page.evaluate(() => window.t.vault.people.map((p) => p.fields.Ville));
  assert.deepEqual(await cities(), ['Nantes']);
  await btn(dlg, 'Remplacer').click();
  await dlg.waitFor({ state: 'detached' });
  assert.deepEqual(await cities(), ['Lyon']);
  await btn(page, 'Modifier le profil Maison').click();
  await page.evaluate(() => window.t.vault.profiles.remove('p'));
  await btn(dlg, 'Enregistrer').click();
  await dlg.getByText(/^Supprimé entre-temps/).waitFor();
  assert.deepEqual(await cities(), []);
});

test('confirmation words accept any case, with or without accents', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await emit(page, 'panel:open', { name: 'settings' });
  const dlg = page.locator('dialog');
  for (const word of ['DÉTRUIRE', 'detruire', 'Détruire ']) {
    await page.evaluate(() => { window.t.vault.state = 'unlocked'; window.t.vault.lock(); });
    await btn(page, 'Détruire le coffre').click();
    await dlg.getByRole('textbox').fill(word);
    await btn(dlg, 'Détruire le coffre').click();
    await dlg.waitFor({ state: 'detached' });
  }
  assert.equal(await page.evaluate(() => window.t.vault.calls.filter((c) => c === 'destroy').length), 3);
});

test('focus stays in dialogs and Escape cancels', async (t) => {
  const page = await open(t, { state: 'locked' });
  await emit(page, 'panel:open', { name: 'vault' });
  await btn(page, 'Déverrouiller').click();
  await page.locator('dialog').waitFor();
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let i = 0; i < 9; i++) {
      await page.keyboard.press(key);
      assert.ok(await page.evaluate(() => document.querySelector('dialog').contains(document.activeElement)));
    }
  }
  await page.keyboard.press('Escape');
  await page.locator('dialog').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Déverrouiller');
});

test('every field has a label and master fields opt out of password saving', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await emit(page, 'panel:open', { name: 'settings' });
  await btn(page, 'Changer le mot de passe maître').click();
  await page.locator('dialog').waitFor();
  const bad = await page.evaluate(() => [...document.querySelectorAll('input, textarea')]
    .filter((el) => !(el.labels?.length || el.getAttribute('aria-label')) || (el.type === 'password' && el.autocomplete !== 'off')).length);
  assert.equal(bad, 0);
});

/* ---------- Hostile text ---------- */

test('hostile text stays text and does not break the layout at 360 px', async (t) => {
  const page = await open(t, { state: 'unlocked', viewport: { width: 360, height: 740 } });
  const tag = '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>';
  const rtl = '\u202Egnp.elif\u202C \u05E9\u05DC\u05D5\u05DD \u0645\u0631\u062D\u0628\u0627';
  const long = 'W'.repeat(300);
  const host = `${'connexion-banque.fr-'.repeat(11)}.pirate.example`;
  for (const [i, username] of [tag, rtl, long].entries()) {
    await submitted(page, { host: i ? `h${i}.fr` : host, username, password: `p${i}`, fields: { [tag]: tag, [long]: long, [rtl]: rtl, Rang: `rang ${i}` } });
    await noOverflow(page);
    await arm(page);
    if (!i) {
      assert.match(await bar(page).innerText(), /pirate\.example/);
      await shot(page, 'mobile-light-hostile-bar');
    }
    await btn(bar(page), 'Enregistrer').click();
    await btn(bar(page), 'Vérifier et enregistrer').waitFor();
    await arm(page);
    await btn(bar(page), 'Vérifier et enregistrer').click();
    await noOverflow(page);
    await btn(page.locator('dialog'), 'Enregistrer').click();
    await bar(page).waitFor({ state: 'detached' });
  }
  await emit(page, 'panel:open', { name: 'vault' });
  await page.getByText('3 entrées').waitFor();
  await noOverflow(page);
  await shot(page, 'mobile-light-hostile-panel');
  await page.getByRole('button', { name: /^Supprimer l’entrée/ }).first().click();
  await noOverflow(page);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.equal(await page.locator('#panel img, #panel script, #prompt img').count(), 0);
  // The stored value is the original, not the shortened one.
  assert.ok((await entries(page)).some((e) => e.username === long));
});

/* ---------- Settings ---------- */

test('change password, export, import', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await emit(page, 'panel:open', { name: 'settings' });
  const dlg = page.locator('dialog');
  await btn(page, 'Changer le mot de passe maître').click();
  await dlg.getByLabel('Mot de passe maître actuel').fill('non');
  await dlg.getByLabel('Nouveau mot de passe maître').fill('une nouvelle phrase');
  await dlg.getByLabel('Confirmez le nouveau').fill('une nouvelle phrase');
  await btn(dlg, 'Changer').click();
  await dlg.getByText('Mot de passe incorrect.').waitFor();
  await dlg.getByLabel('Mot de passe maître actuel').fill(MASTER);
  await btn(dlg, 'Changer').click();
  await dlg.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.t.vault.master), 'une nouvelle phrase');

  await btn(page, 'Exporter').click();
  await dlg.getByLabel('Mot de passe du fichier', { exact: true }).fill('mot de passe du fichier');
  await dlg.getByLabel('Confirmez le mot de passe du fichier').fill('mot de passe du fichier');
  const download = page.waitForEvent('download');
  await btn(dlg, 'Exporter').click();
  assert.match((await download).suggestedFilename(), /^navio-coffre-\d{4}-\d\d-\d\d\.json$/);
  await page.getByText(/Dernier export depuis ce navigateur/).waitFor();

  const chooser = page.waitForEvent('filechooser');
  await btn(page, 'Importer').click();
  await (await chooser).setFiles({ name: '<b>coffre</b>.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
  await dlg.getByText('<b>coffre</b>.json').waitFor();
  await dlg.getByLabel('Mot de passe du fichier').fill('mot de passe du fichier');
  await btn(dlg, 'Importer').click();
  await dlg.waitFor({ state: 'detached' });
  assert.ok((await toasts(page)).some((m) => /2 ajouts, 1 déjà présent/.test(m)));
});

test('erase everything: typed confirmation, destroy first, event only on success', async (t) => {
  const page = await open(t, { state: 'locked' });
  await page.evaluate(() => localStorage.setItem('navio.never-save', '["a.fr"]'));
  await emit(page, 'panel:open', { name: 'settings' });
  await btn(page, 'Tout effacer').click();
  const dlg = page.locator('dialog');
  const cleared = () => page.evaluate(() => window.t.log.filter((l) => l.name === 'data:clear-all').length);
  await dlg.getByRole('textbox').fill('oui');
  await btn(dlg, 'Tout effacer').click();
  await dlg.getByText(/Tapez exactement/).waitFor();
  await shot(page, 'desktop-light-erase');
  assert.deepEqual(await page.evaluate(() => window.t.vault.calls), []);
  await page.evaluate(() => { window.t.vault.failNext = 'storage-unavailable'; });
  await dlg.getByRole('textbox').fill('effacer');
  await btn(dlg, 'Tout effacer').click();
  await dlg.getByText(/refuse l’accès/).waitFor();
  assert.equal(await cleared(), 0);
  await btn(dlg, 'Tout effacer').click();
  await dlg.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.t.log.some((l) => l.name === 'data:clear-all'));
  assert.equal(await cleared(), 1);
  assert.equal(await page.evaluate(() => localStorage.getItem('navio.never-save')), null);
  await page.getByText('Aucun coffre n’existe').waitFor();
});

test('erasing from the interface menu drops a waiting password', async (t) => {
  const page = await open(t, { state: 'unlocked' });
  await submitted(page, { host: 'a.fr', username: 'u', password: 'p' });
  await submitted(page, { host: 'b.fr', username: 'u', password: 'p' });
  await bar(page).waitFor();
  await emit(page, 'data:clear-all', {});
  assert.equal(await bar(page).count(), 0);
});

test('a refused storage is not shown as a missing vault', async (t) => {
  const page = await open(t);
  await page.evaluate(() => { window.t.vault.error = 'storage-unavailable'; });
  await emit(page, 'panel:open', { name: 'vault' });
  await page.getByText(/refuse l’accès au stockage/).waitFor();
  assert.equal(await btn(page, 'Créer le coffre').count(), 0);
});

/* ---------- With the real Vault ---------- */

test('works with the real Vault class', async (t) => {
  const page = await open(t, { query: '?real', clock: false });
  const fill = async (button) => {
    const dlg = page.locator('dialog');
    await dlg.waitFor();
    for (const input of await dlg.locator('input[type=password]').all()) await input.fill(MASTER);
    if (await dlg.getByRole('checkbox').count()) await dlg.getByRole('checkbox').check();
    await btn(dlg, button).click();
    await dlg.waitFor({ state: 'detached' });
  };
  await submitted(page, { host: 'exemple.fr', username: 'camille', password: 'un', fields: { Nom: 'Dupont', Ville: 'Lyon' } });
  await page.waitForTimeout(600);
  await btn(bar(page), 'Enregistrer').click();
  await fill('Créer le coffre');
  await btn(bar(page), 'Vérifier et enregistrer').waitFor();
  await page.waitForTimeout(600);
  await btn(bar(page), 'Vérifier et enregistrer').click();
  await btn(page.locator('dialog'), 'Enregistrer').click();
  await bar(page).waitFor({ state: 'detached' });
  await submitted(page, { host: 'exemple.fr', username: 'camille', password: 'deux' });
  await page.waitForTimeout(600);
  await btn(bar(page), 'Mettre à jour').click();
  await bar(page).waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => [window.t.vault.list().map((e) => e.password), window.t.vault.profiles.list().map((p) => p.fields)]),
    [['deux'], [{ Nom: 'Dupont', Ville: 'Lyon' }]]);
  await page.reload();
  await page.waitForFunction(() => window.t);
  await emit(page, 'panel:open', { name: 'vault' });
  await btn(page.locator('#panel'), 'Déverrouiller').click();
  await fill('Déverrouiller');
  await page.getByText('1 entrée', { exact: true }).waitFor();
  await emit(page, 'panel:open', { name: 'settings' });
  await btn(page, 'Exporter').click();
  const download = page.waitForEvent('download');
  await fill('Exporter');
  const text = await readFile(await (await download).path(), 'utf8');
  // Another window changes, then deletes, what is being edited here.
  const other = await page.context().newPage();
  await other.goto(`${BASE}/__test/harness.html?real`);
  await other.waitForFunction(() => window.t);
  await other.evaluate((pw) => window.t.vault.ready.then(() => window.t.vault.unlock(pw)), MASTER);
  await emit(page, 'panel:open', { name: 'vault' });
  const dialog = page.locator('dialog');
  await page.getByRole('button', { name: /^Modifier l’entrée/ }).click();
  await other.evaluate(() => window.t.vault.save({ ...window.t.vault.list()[0], note: 'écrit ailleurs' }));
  await btn(dialog, 'Enregistrer').click();
  await dialog.getByText('écrit ailleurs').waitFor();
  await btn(dialog, 'Reprendre cette version').click();
  await other.evaluate(() => window.t.vault.remove(window.t.vault.list()[0].id));
  await btn(dialog, 'Remplacer').click();
  await btn(dialog, 'Recréer').click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => window.t.vault.list().map((e) => [e.password, e.note])), [['deux', 'écrit ailleurs']]);
  await emit(page, 'panel:open', { name: 'settings' });
  assert.ok(!/camille|deux|Dupont/.test(text));
  const chooser = page.waitForEvent('filechooser');
  await btn(page, 'Importer').click();
  await (await chooser).setFiles({ name: 'coffre.json', mimeType: 'application/json', buffer: Buffer.from(text) });
  await fill('Importer');
  assert.ok((await toasts(page)).some((m) => /1 déjà présent, 1 en double/.test(m)));
  await btn(page, 'Tout effacer').click();
  await submitted(other, { host: 'attente.fr', username: 'u', password: 'p' });
  await bar(other).waitFor();
  await page.locator('dialog').getByRole('textbox').fill('EFFACER');
  await btn(page.locator('dialog'), 'Tout effacer').click();
  await page.getByText('Aucun coffre n’existe').waitFor();
  await bar(other).waitFor({ state: 'detached' });
});

/* ---------- Pages and appearance ---------- */

const PAGES = ['aide', 'confidentialite', 'conditions', 'mentions-legales', 'signaler'];

for (const [name, viewport] of [['desktop', { width: 1200, height: 800 }], ['mobile', { width: 360, height: 740 }]]) {
  for (const colorScheme of ['light', 'dark']) {
    test(`appearance: ${name}, ${colorScheme}`, async (t) => {
      const page = await open(t, { state: 'unlocked', viewport, colorScheme });
      const save = (part) => shot(page, `${name}-${colorScheme}-${part}`);
      await seed(page, SEED);
      await page.evaluate(() => window.t.vault.people.push({ id: 'p', label: 'Maison', fields: { Nom: 'Camille Dupont', 'E-mail': 'camille@exemple.fr', Adresse: '12 rue des Lilas, 69000 Lyon' } }));
      await emit(page, 'tab:changed', { tabId: '1', url: 'https://zoo.fr/', host: 'zoo.fr' });
      await submitted(page, { host: 'exemple.fr', username: 'camille', password: 'x' });
      await bar(page).waitFor();
      await emit(page, 'panel:open', { name: 'vault' });
      await page.getByText('3 entrées').waitFor();
      await noOverflow(page);
      await save('panel');
      await page.getByRole('button', { name: 'Modifier le profil Maison' }).click();
      await noOverflow(page);
      await save('profile');
      await page.keyboard.press('Escape');
      await emit(page, 'panel:open', { name: 'settings' });
      await page.getByText('Tout effacer').first().waitFor();
      await noOverflow(page);
      await save('settings');
      await btn(page, 'Changer le mot de passe maître').click();
      await noOverflow(page);
      await save('change-password');
      await page.goto(`${BASE}/pages/aide.html`);
      for (const p of PAGES) {
        const res = await page.goto(`${BASE}/pages/${p}.html`);
        assert.equal(res.status(), 200, p);
        await noOverflow(page);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}-${colorScheme}-page-${p}.png`), fullPage: true });
      }
    });
  }
}

test('operator contact and source: only safe values replace the placeholder', async (t) => {
  assert.deepEqual(contactLink('abuseContact', ' abus@exemple.fr '), { text: 'abus@exemple.fr', href: 'mailto:abus@exemple.fr' });
  assert.deepEqual(contactLink('abuseContact', 'Bureau 12, Lyon'), { text: 'Bureau 12, Lyon' });
  assert.equal(contactLink('abuseContact', 'a@b.fr?bcc=c@d.fr').href, undefined);
  assert.equal(contactLink('sourceUrl', 'https://exemple.fr/navio').href, 'https://exemple.fr/navio');
  for (const bad of ['', null, 5, 'javascript:alert(1)', 'data:text/html,x', 'https://u:p@exemple.fr/', 'a\u202Eb', 'x'.repeat(400)]) {
    assert.equal(contactLink('abuseContact', bad), null);
    assert.equal(contactLink('sourceUrl', bad), null);
  }
  const page = await open(t);
  t.after(() => { config = {}; });
  const go = async (name) => {
    await page.goto(`${BASE}/pages/${name}.html`, { waitUntil: 'networkidle' });
    return page.locator('main').innerText();
  };
  config = { abuseContact: '', sourceUrl: 'javascript:alert(1)' };
  assert.match(await go('signaler'), /À COMPLÉTER : contact pour les abus/);
  assert.match(await go('conditions'), /À COMPLÉTER : adresse du dépôt/);
  config = { abuseContact: 'abus@exemple.fr', sourceUrl: 'https://exemple.fr/navio' };
  assert.doesNotMatch(await go('signaler'), /contact pour les abus/);
  assert.equal(await page.locator('main a[href="mailto:abus@exemple.fr"]').count(), 2);
  for (const name of ['conditions', 'mentions-legales']) {
    assert.doesNotMatch(await go(name), /adresse du dépôt/);
    assert.equal(await page.locator('main a[href="https://exemple.fr/navio"]').count(), 1);
  }
  assert.equal(await page.locator('main a[href="mailto:abus@exemple.fr"]').count(), 1);
});

test('static pages: no inline code, no external resource, working links', async () => {
  for (const p of PAGES) {
    const html = await readFile(path.join(appDir, 'pages', `${p}.html`), 'utf8');
    assert.match(html, /<html lang="fr">/);
    assert.doesNotMatch(html, /<script(?! type="module" src="\/pages\/contact\.js"><\/script>)|<style|\sstyle=|\son\w+=|(?:src|href)="(?:https?:)?\/\//i, p);
    for (const [, href] of html.matchAll(/href="(\/[^"#]*)"/g)) {
      if (href !== '/') await readFile(path.join(appDir, href));
    }
  }
});
