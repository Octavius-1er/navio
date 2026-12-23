# Navio: architecture and contracts

Navio is a browser inside the browser. No accounts, no database. AGPL-3.0-only. All user-facing text is in French.

## Two origins, one Node process
| Origin | Local | Holds | Never |
|---|---|---|---|
| App | `http://localhost:3000` | toolbar, tabs, history, bookmarks, vault | serves proxied bytes, registers a service worker |
| Content | `http://127.0.0.1:3001` | shell, Scramjet, service worker, proxied sites, relay | sees the vault |

Everything on the content origin is considered hostile, the shell included: proxied sites share its origin.
The app embeds ONE iframe (`/shell.html`). The shell holds one inner iframe per tab.
Frame: `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"`, `allow="fullscreen; autoplay; encrypted-media; picture-in-picture; clipboard-write"`.
Plain ES modules, no build step, no framework, no CDN, no inline script or style in the app (strict CSP).

## Configuration (server/config.js)
`PORT` (3000), `CONTENT_PORT` (3001), `APP_ORIGIN`, `CONTENT_ORIGIN` (public origins), `ROLE` = `both` | `app` | `content` (default `both`; with `app` or `content` only that server runs, on PORT), `TOKEN_SECRET` (random at start if absent), `TRUST_PROXY_HOPS` (0), `BLOCKED_HOSTS`, `RELAY_ENABLED`, `ABUSE_CONTACT`, `SOURCE_URL`.

## HTTP
- App: `GET /config.json` -> `{contentOrigin, sourceUrl, abuseContact, version}`; `GET /healthz`; static `public/app`.
- Content: `GET /config.json` -> `{appOrigin}`; `POST /relay-token` -> `{path:"/wisp/<token>/", expiresAt}` or 429/503 `{error}`; `GET /healthz`; WebSocket `/wisp/<token>/`; static `public/content`, `/scramjet/ /controller/ /libcurl/ /utils/`.
- Tokens: HMAC, bound to client IP (IPv6 /64), valid 6 h, reusable so libcurl can reconnect.

## postMessage protocol (v1). Every message: `{navio:1, type, ...}`
Receivers check exact `origin`, `source`, type and field types. Senders use an exact targetOrigin, never `*`. `tabId` is a string made by the app.

App -> shell: `tab:create {tabId,url?}`, `tab:navigate {tabId,url}`, `tab:select {tabId}`, `tab:close {tabId}`, `tab:back|tab:forward|tab:reload|tab:stop {tabId}`, `data:clear {}`.
Shell -> app: `ready {}`, `fatal {code,message}` (codes `unsupported`, `sw`, `relay`, `unknown`), `tab:url {tabId,url}`, `tab:title {tabId,title}`, `tab:icon {tabId,url}` (http/https/data URL; the app must not fetch it from the app origin), `tab:loading {tabId,loading}`, `tab:open {url,openerTabId}` (window.open, target=_blank), `tab:error {tabId,url,message}`, `form:submitted {tabId,username,password,fields}`, `data:cleared {}`, `shortcut {name}` (`newtab|closetab|focusurl|reload|nexttab|prevtab`).

Only `http:` and `https:` URLs are accepted, on both sides. The site of `form:submitted` is ALWAYS taken from the app's own record of the tab's last URL, never from the message.
The app never sends vault data to the shell. In v1 the user copies credentials with a button; no autofill.

## App modules (public/app)
- `index.html`: toolbar, tab strip, `<div id="view">` for the shell iframe, `<div id="panel">`, `<div id="prompt">`. Loads only `/js/main.js` and the CSS files `/css/app.css`, `/css/vault.css`.
- `js/main.js` boots, `js/bus.js` exports `bus` (EventTarget with `emit(name, detail)` and `on(name, fn)`).
- `js/shell-client.js`: `createShell({container, contentOrigin})` -> `{send(type, data), on(type, fn), frame}`.
- `js/vault/crypto.js` (pure, runs in Node 22 and browsers): `createVault(password)`, `unlock(record,password)`, `seal(session,data)`, `changePassword(...)`, `exportFile(...)`, `importFile(text,password)`.
- `js/vault/store.js`: class `Vault` with `status()` -> `none|locked|unlocked`, `create(pw)`, `unlock(pw)`, `lock()`, `list(host?)`, `save(entry)`, `remove(id)`, `profiles` CRUD, `changePassword(old,new)`, `exportText(pw)`, `importText(text,pw)`, `destroy()`, `onchange(fn)`. Entry: `{id,host,username,password,note,createdAt,updatedAt}`. Profile: `{id,label,fields}`.
- `js/vault/ui.js`: `mountVault({vault,bus,panel,prompt})`. Listens to bus `form:submitted {host,username,password,fields}` and `panel:open {name}` (`vault`, `settings`). Emits `data:clear-all`.
- Bus events from the UI: `tab:changed {tabId,url,host}`, `panel:open {name}`, `toast {message}`.
- IndexedDB `navio-app`: owned by the vault (store `vault`). UI state (tabs, history, bookmarks) in localStorage keys `navio.*`.

## Ownership (edit only your own files)
1. Server: `server/**`, `test/server/**`, `Dockerfile`, `.dockerignore`, `render.yaml`, `.env.example`.
2. Shell: `public/content/**`, `test/shell/**`.
3. Interface: `public/app/index.html`, `public/app/css/app.css`, `public/app/js/*.js`, `public/app/img/**`, `test/ui/**`.
4. Vault core: `public/app/js/vault/crypto.js`, `store.js`, `public/app/js/vault/vendor/**`, `test/vault/**`.
5. Vault screens and pages: `public/app/js/vault/ui.js`, `public/app/css/vault.css`, `public/app/pages/**`, `test/vault-ui/**`.
`package.json`, this file and the README belong to the lead. Need a dependency or a contract change? Say so in your report instead of editing.

## Contract additions (vault core, delivered)
- Await `vault.ready` before reading `status()`; until then it says `none`.
- When editing an entry or profile, pass back its `updatedAt`, so a stale form gets `conflict` instead of overwriting newer data.
- Extra error codes: `invalid-input`, `not-found`. `store.js` also exports `VaultError`, `checkPassword`, `normalizeHost`.
- `onchange(fn)` calls `fn({status, reason})` and returns an unsubscribe function. `importText` returns `{added, skipped, conflicts}`.
- Profile `fields` is a flat name-to-string map. Hosts match exactly: `www.` and subdomains are separate sites.
- `lock()` locks every Navio tab; idle and pagehide locks affect only their own tab. `destroy()` asks for no password: the UI must confirm.

## Contract additions (vault screens, delivered)
- `ui.js` emits `panel:closed {name}` and also listens to `data:clear-all`. `mountVault` returns `{destroy()}`.
- localStorage keys owned by the vault screens: `navio.never-save`, `navio.last-export` (erased with the other `navio.*` keys).

## Contract additions (server, delivered)
- `/relay-token` refusals: 403, 429 or 503 with `{error: French text, code}`. `expiresAt` is in milliseconds.
- A refused WebSocket gets 403, 404, 429 or 503. Close code 1008 = quota reached, 1001 = server restart.
- Tokens are bound to the client IP: when the IP changes, the shell asks for a new token.
- Extra settings: `HOST` and the `RELAY_*` limits, documented in `.env.example`.

## Contract additions (interface, delivered)
- `/#open=<encoded http(s) url>` opens a page in a new tab. `/?temporaire` starts a temporary session.
- After `data:cleared` the shell restarts and sends `ready` again; the app waits for it.
- `panel:open` also carries `history` and `bookmarks`, shown in `#side` (owned by the interface), not `#panel`.

## Contract additions (shell, delivered)
- App COOP is `same-origin-allow-popups`: with `same-origin`, sign-in popups opened by a proxied page lose their opener and fail.
- Pages opened outside Navio return to the app through `/#open=<encoded url>`.
- `ready` can arrive again (data cleared in this or another window). `fatal` can arrive mid-session (quota) or instead of `data:cleared`.
- `form:submitted` can have an empty password; `fields` uses autofill names such as `given-name` and `tel`.

## Contract changes (after testing)
- `form:submitted` (message and bus event) has an optional `previousPassword` string: the old password typed in a password-change form. It is only used to find which saved entry to update; it is never displayed or stored.
- A profile is `{id, label, fields, createdAt, updatedAt}`, checked on save like entries. A date of 0 means unknown.
- Saving an id deleted elsewhere is refused with `not-found` (`reason`: `vault`, `entry`, `profile`). `conflict` reasons: `entry-changed`, `profile-changed`, `exists`, `busy`.
- `tab:open` has an optional boolean `background` (Ctrl/Cmd or middle click): the app opens the tab without selecting it.
- New shell -> app message `tab:history {tabId, canBack, canForward}` (booleans), sent when either changes. The app uses it to enable the Back and Forward buttons.
- New app -> shell message `tab:pause {tabId}`, sent when Home covers a page: pauses its video and audio elements.
- Safe mode (on by default, `navio.settings.safe`): app -> shell message `settings {safe}`, sent after `ready` and before any tab when it differs from the default. The shell connects to `/wisp/<token>/` in safe mode and `/wisp/<token>~open/` otherwise; the relay then maps search engines to the hosts in `server/safe-search.js`. `mountVault` takes an optional `safeMode {get, set}`.
- Access code (optional, `ACCESS_CODE`, content role): `POST /relay-token` then needs header `x-navio-code` (percent-encoded), else 401 `code_required` / `code_wrong`; 5 wrong codes per minute per client. The token secret is derived from the code. The shell sends `fatal {code: "access"}`, the app answers `access {code}` (stored in `navio.access`). The code passes through the hostile content origin, so it protects the relay only and must not be reused as a password.
