import test from "node:test";
import assert from "node:assert/strict";
import { Library } from "../../public/app/js/library.js";
import { Storage } from "../../public/app/js/storage.js";

function fakeArea({ quota = Infinity, data = {} } = {}) {
  const map = new Map(Object.entries(data));
  return {
    map,
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    removeItem: (k) => map.delete(k),
    setItem(k, v) {
      const used = [...map].reduce((sum, [key, value]) => sum + (key === k ? 0 : key.length + value.length), 0);
      if (used + k.length + v.length > quota) throw new DOMException("plein", "QuotaExceededError");
      map.set(k, v);
    },
  };
}
const make = (options = {}, extra = {}) => {
  const area = fakeArea(options);
  const problems = [];
  const storage = new Storage({ area: () => area, onProblem: (kind) => problems.push(kind), ...extra });
  let clock = 1_000_000;
  return { area, problems, storage, library: new Library(storage, { now: () => (clock += 1000), delay: 1 }) };
};

test("historique : une ligne par adresse, relu après rechargement", () => {
  const { library, storage } = make();
  library.visit("https://a.example/", "A");
  library.visit("https://b.example/", "B");
  library.visit("https://a.example/");
  library.flush();
  assert.deepEqual(new Library(storage).history.map((v) => [v.u, v.t, v.n]), [["https://a.example/", "A", 2], ["https://b.example/", "B", 1]]);
});

test("stockage plein : l'historique ancien cède la place aux favoris", () => {
  const { library, problems, area } = make({ quota: 3000 });
  for (let i = 0; i < 100; i++) library.visit(`https://site-${i}.example/`, `Site ${i}`);
  library.flush();
  assert.ok(library.history.length > 0 && library.history.length < 100);
  library.toggleBookmark("https://favori.example/", "Favori");
  assert.match(area.getItem("navio.bookmarks"), /favori/);
  assert.deepEqual(problems, []);
});

test("stockage totalement plein : signalé une seule fois, sans exception", () => {
  const { library, problems } = make({ quota: 5 });
  library.toggleBookmark("https://a.example/", "A");
  library.toggleBookmark("https://b.example/", "B");
  assert.deepEqual(problems, ["full"]);
  assert.equal(library.bookmarks.length, 2);
});

test("stockage indisponible", () => {
  const problems = [];
  const storage = new Storage({ area: () => { throw new DOMException("refus", "SecurityError"); }, onProblem: (k) => problems.push(k) });
  const library = new Library(storage);
  library.toggleBookmark("https://a.example/", "A");
  assert.equal(library.isBookmarked("https://a.example/"), true);
  assert.deepEqual(problems, ["unavailable"]);
  assert.doesNotThrow(() => storage.clear());
});

test("données abîmées ou dangereuses ignorées", () => {
  const { library } = make({ data: {
    "navio.history": "{pas du json",
    "navio.bookmarks": JSON.stringify([null, 3, { u: "javascript:alert(1)", t: "x" }, { u: "https://ok.example/", t: { a: 1 } }, { u: "https://ok.example/" }]),
    "navio.settings": JSON.stringify({ engine: "__proto__" }),
    "navio.shortcuts": JSON.stringify([]),
  } });
  assert.deepEqual(library.history, []);
  assert.deepEqual(library.bookmarks.map((b) => [b.u, b.t]), [["https://ok.example/", ""]]);
  assert.equal(library.engine, "duckduckgo");
  assert.deepEqual(library.shortcuts, []);
});

test("session temporaire : rien n'est écrit", () => {
  const { library, area } = make({ data: { "navio.history": JSON.stringify([{ u: "https://avant.example/", a: 1 }]), "navio.bookmarks": JSON.stringify([{ u: "https://f.example/" }]) } }, { temporary: true });
  const before = JSON.stringify([...area.map]);
  assert.equal(library.history.length, 0);
  assert.equal(library.bookmarks.length, 1);
  library.visit("https://secret.example/", "Secret");
  library.toggleBookmark("https://secret.example/");
  library.setEngine("bing");
  library.flush();
  assert.equal(JSON.stringify([...area.map]), before);
});

test("suggestions : sans accents, nom de site d'abord", () => {
  const { library } = make();
  library.visit("https://www.meteo.example/paris", "Météo Paris");
  library.visit("https://blog.example/meteo", "Un billet");
  library.toggleBookmark("https://autre.example/", "La météo marine");
  assert.deepEqual(library.suggest("météo").map((s) => s.url), ["https://www.meteo.example/paris", "https://autre.example/", "https://blog.example/meteo"]);
  assert.deepEqual(library.suggest("meteo paris").length, 1);
  assert.deepEqual(library.suggest("  "), []);
});

test("raccourcis", () => {
  const { library } = make();
  assert.equal(library.shortcuts.length, 6);
  library.setShortcut("https://x.example/", "", null);
  assert.equal(library.shortcuts.at(-1).t, "x.example");
  library.setShortcut("https://y.example/", "Y", "https://x.example/");
  assert.equal(library.shortcuts.at(-1).u, "https://y.example/");
  library.moveShortcut("https://y.example/", -1);
  assert.equal(library.shortcuts.at(-2).u, "https://y.example/");
  library.removeShortcut("https://y.example/");
  assert.equal(library.shortcuts.length, 6);
});

test("clear n'efface que navio.*", () => {
  const { storage, area } = make({ data: { "navio.a": "1", "navio.b": "2", autre: "3" } });
  storage.clear();
  assert.deepEqual([...area.map.keys()], ["autre"]);
});

test("deux fenêtres : visites simultanées fusionnées, suppressions respectées", () => {
  const { storage, library: one } = make();
  const two = new Library(storage, { now: () => 5_000_000, delay: 10_000 });
  one.visit("https://a.example/", "A");
  two.visit("https://b.example/", "B");
  one.flush(); two.flush();
  const saved = () => storage.read("history").map((v) => [v.u, v.n]);
  assert.deepEqual(saved(), [["https://b.example/", 1], ["https://a.example/", 1]]);
  one.visit("https://c.example/", "C");
  one.reload("history"); // événement « storage » reçu avant l’écriture
  one.flush();
  assert.equal(saved().length, 3);
  one.forget("https://a.example/");
  assert.deepEqual(saved().map(([u]) => u), ["https://c.example/", "https://b.example/"]);
  one.visit("https://d.example/");
  one.reload("history", true); // tout a été effacé ailleurs
  assert.equal(one.history.some((v) => v.u === "https://d.example/"), false);
  one.clearHistory();
  assert.deepEqual(saved(), []);
});

test("deux fenêtres : une visite écrasée par l’autre est remise", async () => {
  const { storage, library } = make();
  library.visit("https://a.example/", "A");
  library.flush();
  storage.write("history", [{ u: "https://b.example/", t: "B", a: 1, n: 1 }]); // l’autre fenêtre a écrit sans voir la visite
  library.reload("history");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(storage.read("history").map((v) => [v.u, v.t]), [["https://a.example/", "A"], ["https://b.example/", "B"]]);
  library.clearHistory();
  library.reload("history");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(storage.read("history"), []);
});
