// What is read from forms, on pages written here. Every value is invented.
import assert from "node:assert/strict";
import { test } from "node:test";
import { looksLikeCard, looksLikeCardForm, pickPasswords } from "../../public/content/shell/forms.js";
import { sameOwner } from "../../public/content/shell/hosts.js";
import { setUp } from "./chrome.js";

const { browserTest, open, shared } = setUp({ appPort: 4205, contentPort: 4206 });
let count = 0;

/** Opens each `[name, html, values, action, expected]` and compares the messages. `action`: a selector to click, or a function. */
async function check(t, cases) {
  const app = await open(t);
  await app.send("tab:create", { tabId: "a" }); await app.send("tab:select", { tabId: "a" });
  for (const [name, html, values, action, expected] of cases) {
    const path = `/case${++count}`;
    shared.servers.pages.set(path, `<title>Page</title>${html}<script>addEventListener("submit", (e) => e.preventDefault());</script>`);
    const frame = await app.go("a", path, false, `http://h${count}.test`);
    for (const [selector, value] of Object.entries(values)) await frame.fill(selector, value);
    if (typeof action === "string") await frame.click(action); else await action(frame, app);
    await app.page.waitForTimeout(200);
    const sent = (await app.log()).filter((m) => m.type === "form:submitted").map(({ navio, type, tabId, ...rest }) => rest);
    assert.deepEqual(sent, expected, name);
  }
}

browserTest("nothing is read from a card form", (t) => check(t, [
  ["neutral names, code typed as a password", `<form><input name=f1><input name=f2><input name=f3 type=password><button>Payer</button></form>`,
    { "[name=f1]": "4242 4242 4242 4242", "[name=f2]": "12/29", "[name=f3]": "987" }, "button", []],
  ["mistyped number", `<form><input name=f1><input name=f2><input name=f3 type=password><button>Payer</button></form>`,
    { "[name=f1]": "4242 4242 4242 4241", "[name=f2]": "12 / 2029", "[name=f3]": "987" }, "button", []],
  ["labels only", `<form><label>Titulaire<input name=holder></label><label>Numéro<input name=num></label><label>Validité<input name=val></label><label>Code à 3 chiffres<input name=code3 type=password></label><button>Payer</button></form>`,
    { "[name=holder]": "ANN TEST", "[name=num]": "4242424242424242", "[name=val]": "12/29", "[name=code3]": "987" }, "button", []],
  ["number in four boxes, with an address", `<form><input name=fullname><input name=address><input name=n1><input name=n2><input name=n3><input name=n4><button>Payer</button></form>`,
    { "[name=fullname]": "Ann Test", "[name=address]": "1 rue X", "[name=n1]": "4242", "[name=n2]": "4242", "[name=n3]": "4242", "[name=n4]": "4242" }, "button", []],
  ["security code alone", `<form><input name=fullname><input name=s type=password placeholder=CVC><button>Payer</button></form>`,
    { "[name=fullname]": "Ann Test", "[name=s]": "987" }, "button", []],
]));

browserTest("codes are neither names nor passwords", (t) => check(t, [
  ["code by e-mail", `<form><label>Code reçu par e-mail<input name=code></label><label>Nouveau mot de passe<input type=password name=np></label><button>Valider</button></form>`,
    { "[name=code]": "482913", "[name=np]": "Pw-a-xx" }, "button", [{ username: "", password: "Pw-a-xx", fields: {} }]],
  ["code by phone, then the password", `<form id=one><label>Code sent to your phone<input name=code></label><button>Next</button></form><form id=two><input type=password name=p><button>OK</button></form>`,
    { "[name=code]": "771204" }, async (f) => { await f.click("#one button"); await f.fill("[name=p]", "Pw-b-xx"); await f.click("#two button"); },
    [{ username: "", password: "Pw-b-xx", fields: {} }]],
  ["six digits typed as a password", `<form><label>Code à 6 chiffres<input name=code type=password></label><button>Valider</button></form>`, { "[name=code]": "338811" }, "button", []],
  ["the same without any label", `<form><input name=x1><input name=x2 type=password><button>Valider</button></form>`, { "[name=x1]": "12/29", "[name=x2]": "338811" }, "button", []],
  ["a date is not a name", `<form><input name=x1><input name=x2 type=password><button>Valider</button></form>`, { "[name=x1]": "12/29", "[name=x2]": "Pw-c-xx" }, "button", [{ username: "", password: "Pw-c-xx", fields: {} }]],
  ["login with an authenticator code", `<form><input name=user><input type=password name=p><input name=code placeholder="Code à 6 chiffres"><button>Login</button></form>`,
    { "[name=user]": "ann", "[name=p]": "Pw-d-xx", "[name=code]": "102938" }, "button", [{ username: "ann", password: "Pw-d-xx", fields: {} }]],
  ["a customer number is a name", `<form><label>Numéro client<input name=n></label><input type=password name=p><button>Login</button></form>`,
    { "[name=n]": "12345678", "[name=p]": "Pw-e-xx" }, "button", [{ username: "12345678", password: "Pw-e-xx", fields: {} }]],
]));

const change = (...names) => `<form>${names.map((name) => `<input type=password name="${name}">`).join("")}<button>OK</button></form>`;
const changed = [{ username: "", password: "Pw-new", previousPassword: "Pw-old", fields: {} }];
browserTest("a password change gives the new and the old password, in any order", (t) => check(t, [
  ["old, new, repeat", change("a", "b", "c"), { "[name=a]": "Pw-old", "[name=b]": "Pw-new", "[name=c]": "Pw-new" }, "button", changed],
  ["new, repeat, current", change("new_password", "confirm_password", "current_password"), { "[name=new_password]": "Pw-new", "[name=confirm_password]": "Pw-new", "[name=current_password]": "Pw-old" }, "button", changed],
  ["new then current", change("newPassword", "currentPassword"), { "[name=newPassword]": "Pw-new", "[name=currentPassword]": "Pw-old" }, "button", changed],
  ["labels", `<form><label>Nouveau mot de passe<input type=password name=x></label><label>Ancien mot de passe<input type=password name=y></label><button>OK</button></form>`, { "[name=x]": "Pw-new", "[name=y]": "Pw-old" }, "button", changed],
  ["autocomplete", `<form><input type=password name=x autocomplete=new-password><input type=password name=y autocomplete=current-password><button>OK</button></form>`, { "[name=x]": "Pw-new", "[name=y]": "Pw-old" }, "button", changed],
  ["a repeat that differs", change("current", "new", "confirm"), { "[name=current]": "Pw-old", "[name=new]": "Pw-new", "[name=confirm]": "Pw-nwe" }, "button", []],
]));

const encrypting = `<form><input name=user><input type=password name=p><button type=button id=b>Login</button></form>
  <script>b.onclick = () => setTimeout(() => { document.querySelector("[name=p]").value = "ENCRYPTED"; document.forms[0].requestSubmit(); }, 300);</script>`;
browserTest("a password replaced by the page is not sent, a correction is", (t) => check(t, [
  ["encrypted 300 ms after the click", encrypting, { "[name=user]": "ann", "[name=p]": "Pw-f-xx" },
    async (f, app) => { await f.click("#b"); await app.page.waitForTimeout(700); }, [{ username: "ann", password: "Pw-f-xx", fields: {} }]],
  ["corrected by the user", `<form><input name=user><input type=password name=p><button>Login</button></form>`, { "[name=user]": "ann", "[name=p]": "Pw-g-x" },
    async (f, app) => { await f.click("button"); await app.page.waitForTimeout(50); await f.click("[name=p]"); await app.page.keyboard.press("End"); await app.page.keyboard.type("x"); await f.click("button"); },
    [{ username: "ann", password: "Pw-g-x", fields: {} }, { username: "ann", password: "Pw-g-xx", fields: {} }]],
]));

const loose = (button) => `<div><input id=u placeholder="Identifiant"><input id=p type=password><button id=show>Afficher</button>${button}</div>`;
const looseCase = (name, button) => [name, loose(button), { "#u": "ann", "#p": "Pw-h-xx" },
  async (f) => { await f.click("#show"); await f.click("#b"); }, [{ username: "ann", password: "Pw-h-xx", fields: {} }]];
browserTest("finds passwords without a form, or with fields outside it", (t) => check(t, [
  looseCase("S'identifier", `<button id=b>S'identifier</button>`),
  looseCase("S’identifier", `<button id=b>S’identifier</button>`),
  looseCase("OK", `<button id=b>OK</button>`),
  looseCase("arrow", `<button id=b>→</button>`),
  ["password alone", `<div><input id=p type=password><button id=b>OK</button></div>`, { "#p": "Pw-i-xx" }, "#b", [{ username: "", password: "Pw-i-xx", fields: {} }]],
  ["form=id", `<input form=x name=user><input form=x type=password name=p><form id=x><button>Login</button></form>`,
    { "[name=user]": "ann", "[name=p]": "Pw-j-xx" }, "button", [{ username: "ann", password: "Pw-j-xx", fields: {} }]],
  ["field of another form", `<form id=x><input name=user><input type=password name=p><input form=y name=email><button>Login</button></form><form id=y></form>`,
    { "[name=user]": "ann", "[name=p]": "Pw-k-xx", "[name=email]": "other@x.test" }, "button", [{ username: "ann", password: "Pw-k-xx", fields: {} }]],
]));

browserTest("decoys and newsletters do not become the name", (t) => check(t, [
  ["off-screen field", `<form><input name=email style="position:absolute;left:-9999px" value=decoy@x.test><input name=mail><input type=password name=p><button>Login</button></form>`,
    { "[name=mail]": "ann@x.test", "[name=p]": "Pw-l-xx" }, "button", [{ username: "ann@x.test", password: "Pw-l-xx", fields: { email: "ann@x.test" } }]],
  ["a real field scrolled out of view", `<div style="height:200px;overflow:auto"><form><input name=mail><div style="height:900px"></div><input type=password name=p><button>Login</button></form></div>`,
    { "[name=mail]": "ann@x.test", "[name=p]": "Pw-m-xx" }, "button", [{ username: "ann@x.test", password: "Pw-m-xx", fields: { email: "ann@x.test" } }]],
  ["newsletter, then a password", `<form id=one><input name=newsletter_email><button>Envoyer</button></form><form id=two><input type=password name=p><button>OK</button></form>`,
    { "[name=newsletter_email]": "friend@x.test" }, async (f) => { await f.click("#one button"); await f.fill("[name=p]", "Pw-n-xx"); await f.click("#two button"); },
    [{ username: "", password: "Pw-n-xx", fields: {} }]],
]));

browserTest("the name of a first step goes only to the same site", async (t) => {
  const app = await open(t);
  shared.servers.pages.set("/password", `<title>Password</title><form action="/login" method=post><input type=password name=p><button>OK</button></form>`);
  await app.send("tab:create", { tabId: "a" }); await app.send("tab:select", { tabId: "a" });
  for (const [from, to, name] of [["shopa.co.uk", "shopb.co.uk", ""], ["ann.github.io", "bob.github.io", ""], ["www.shop.test", "login.shop.test", "ann@x.test"]]) {
    const path = `/first${++count}`;
    shared.servers.pages.set(path, `<title>Step 1</title><form action="/to/${encodeURIComponent(`http://${to}/password`)}"><input name=identifier type=email><button>Next</button></form>`);
    const frame = await app.go("a", path, false, `http://${from}`);
    await frame.fill("input", "ann@x.test");
    await app.clear();
    await frame.click("button");
    await app.wait("tab:url", { url: `http://${to}/password` });
    await app.wait("tab:loading", { loading: false });
    await app.frame("/password").fill("input", "Pw-o-xx");
    await app.frame("/password").click("button");
    assert.equal((await app.wait("form:submitted")).username, name, `${from} -> ${to}`);
  }
});

test("hosts of one owner", () => {
  for (const [a, b] of [["a.test", "a.test"], ["www.shop.com", "login.shop.com"], ["www.shop.co.uk", "id.shop.co.uk"], ["ann.github.io", "ann.github.io"]]) assert.ok(sameOwner(a, b), `${a} ${b}`);
  for (const [a, b] of [["shopa.co.uk", "shopb.co.uk"], ["a.com.br", "b.com.br"], ["a.github.io", "b.github.io"], ["a.onrender.com", "b.onrender.com"], ["a.vercel.app", "b.vercel.app"],
    ["a.pages.dev", "b.pages.dev"], ["a.com", "b.com"], ["1.2.3.4", "9.2.3.4"], ["[::1]", "[::2]"], ["localhost", "a.localhost"], ["", ""]]) assert.ok(!sameOwner(a, b), `${a} ${b}`);
});

test("card numbers and card forms", () => {
  const item = (value, text = "") => ({ value, text, auto: [""] });
  assert.ok(looksLikeCard("4242-4242 4242.4242") && !looksLikeCard("4242424242424241") && !looksLikeCard("0600000000"));
  assert.ok(looksLikeCardForm([item("12/29"), item("123")]) && looksLikeCardForm([item("x", "cardnumber")]) && looksLikeCardForm([item("x", "MM / AA")]));
  assert.ok(!looksLikeCardForm([item("12/04/1990", "Date de naissance JJ/MM/AAAA"), item("75001", "code postal")]));
});

test("one password, or a sign-up with a repeat", () => {
  const item = (value, text = "", ...auto) => ({ value, text, auto });
  assert.deepEqual(pickPasswords([]), { current: "" });
  assert.deepEqual(pickPasswords([item("a", "old password")]), { current: "a" });
  assert.deepEqual(pickPasswords([item("a", "password"), item("a", "confirm password")]), { current: "a" });
});
