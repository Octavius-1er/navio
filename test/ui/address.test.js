import test from "node:test";
import assert from "node:assert/strict";
import { cleanText, describeUrl, displayHost, joinLines, normalizeUrl, parseInput, searchUrl } from "../../public/app/js/address.js";

const url = (input, expected) => assert.deepEqual(parseInput(input), { kind: "url", url: expected }, input);
const search = (input, query = input.trim()) => {
  const result = parseInput(input);
  assert.equal(result.kind, "search", `${input} -> ${JSON.stringify(result)}`);
  assert.equal(result.query, query);
};

test("adresses", () => {
  url("wikipedia.org", "https://wikipedia.org/");
  url("  Wikipedia.ORG  ", "https://wikipedia.org/");
  url("fr.wikipedia.org/wiki/Été?x=1#y", "https://fr.wikipedia.org/wiki/%C3%89t%C3%A9?x=1#y");
  url("http://example.com", "http://example.com/");
  url("HTTPS://example.com/a b", "https://example.com/a%20b");
  url("https://example.com/a\nb", "https://example.com/ab");
  url("//example.com/x", "https://example.com/x");
  url("example.com:8080/x", "https://example.com:8080/x");
  url("example.com?q=1", "https://example.com/?q=1");
  url("example.com.", "https://example.com./");
  url("youtu.be", "https://youtu.be/");
});

test("machines locales", () => {
  url("localhost", "http://localhost/");
  url("localhost:3000", "http://localhost:3000/");
  url("localhost:3000/chemin", "http://localhost:3000/chemin");
  url("app.localhost", "http://app.localhost/");
  url("192.168.1.1", "http://192.168.1.1/");
  url("127.0.0.1:8080/a", "http://127.0.0.1:8080/a");
  url("[::1]:3000", "http://[::1]:3000/");
  url("serveur:8080", "http://serveur:8080/");
});

test("noms internationalisés", () => {
  url("académie-française.fr", "https://xn--acadmie-franaise-npb1a.fr/");
  url("例え.jp", "https://xn--r8jz45g.jp/");
  url("例え。jp", "https://xn--r8jz45g.jp/");
  url("xn--r8jz45g.jp", "https://xn--r8jz45g.jp/");
});

test("recherches", () => {
  search("bonjour");
  search("météo à Paris");
  search("  recette de crêpes ");
  search("qu'est-ce que l'été ?");
  search("wikipedia.org histoire");
  search("3.14");
  search("1.2.3");
  search("999.1.1.1");
  search("index.html");
  search("script.js");
  search("e.g");
  search("jean@example.com");
  search("site:example.com");
  search("recette: tarte aux pommes");
  search("C++");
  search("a..b");
  search("-exemple-.fr");
  search("?wikipedia.org", "wikipedia.org");
  search("ligne une\nligne deux", "ligne une ligne deux");
  search("12:30");
  search("example.com:99999");
});

test("saisies vides", () => {
  for (const input of ["", "   ", "\n", "?", "\u200b", null, undefined]) assert.equal(parseInput(input).kind, "empty");
});

test("protocoles refusés", () => {
  const refused = [
    "javascript:alert(1)", "JavaScript:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "\u0001javascript:alert(1)",
    "javascript: alert(1)", "javascript://example.com/%0aalert(1)", "data:text/html,<b>x</b>", "file:///etc/passwd",
    "blob:https://example.com/x", "about:blank", "view-source:https://example.com", "ftp://example.com", "chrome://settings",
    "mailto:a@example.com", "ws://example.com", "inconnu://example.com", "tel:112",
  ];
  for (const input of refused) assert.equal(parseInput(input).kind, "blocked", input);
  for (const input of ["http://", "https://exa mple.com", "http://[::1"]) assert.equal(parseInput(input).kind, "invalid", input);
});

test("adresse coupée en plusieurs lignes", () => {
  url("exemple.fr/che\nmin", "https://exemple.fr/chemin");
  url("https://exemple.fr/a?x=1\r\n  &y=2\n", "https://exemple.fr/a?x=1&y=2");
  url("https://www.exem\nple.fr/x", "https://www.exemple.fr/x");
  search("exemple.fr\nautre.fr", "exemple.fr autre.fr");
  search("bonjour\nexemple.fr", "bonjour exemple.fr");
  search("exemple.fr\nest un site", "exemple.fr est un site");
  assert.equal(joinLines("https://a.fr/\nhttps://b.fr/"), "https://a.fr/\nhttps://b.fr/");
  assert.equal(parseInput("java\nscript:alert(1)").kind, "blocked");
});

test("moteurs", () => {
  assert.equal(parseInput("été & hiver").url, "https://duckduckgo.com/?q=%C3%A9t%C3%A9%20%26%20hiver");
  assert.equal(parseInput("chat", "qwant").url, "https://www.qwant.com/?q=chat");
  assert.equal(parseInput("chat", "google").url, "https://www.google.com/search?q=chat");
  assert.equal(parseInput("chat", "bing").url, "https://www.bing.com/search?q=chat");
  assert.equal(parseInput("chat", "constructor").url, "https://duckduckgo.com/?q=chat");
  assert.doesNotThrow(() => searchUrl("\ud83d"));
});

test("normalizeUrl", () => {
  assert.equal(normalizeUrl("https://banque.fr@pirate.example/"), "https://pirate.example/");
  assert.equal(normalizeUrl("javascript:alert(1)"), null);
  assert.equal(normalizeUrl("//example.com"), null);
  assert.equal(normalizeUrl({ toString: () => "https://example.com" }), null);
  assert.equal(normalizeUrl(`https://example.com/${"a".repeat(9000)}`), null);
});

test("affichage du nom de site", () => {
  assert.equal(displayHost("xn--acadmie-franaise-npb1a.fr"), "académie-française.fr");
  assert.equal(displayHost("xn--80ak6aa92e.com"), "xn--80ak6aa92e.com"); // « apple » en cyrillique
  assert.equal(displayHost("xn--r8jz45g.jp"), "xn--r8jz45g.jp");
  assert.equal(displayHost("xn--zzzzzzzzzzzzzzzz.com"), "xn--zzzzzzzzzzzzzzzz.com");
  assert.deepEqual(describeUrl("https://a.example:8443/x?y#z"), { scheme: "https", host: "a.example", technicalHost: "a.example", port: "8443", rest: "/x?y#z" });
  assert.equal(describeUrl("https://a.example/Wikip%C3%A9dia%20x%E2%80%AEy%2F%FF").rest, "/Wikipédia%20x%E2%80%AEy%2F%FF");
  assert.equal(describeUrl("rien"), null);
});

test("texte des pages", () => {
  assert.equal(cleanText("  a\n\u202eb\u0000c "), "a b c");
  assert.equal(cleanText({}), "");
  assert.equal(cleanText("x".repeat(500)).length, 200);
});
