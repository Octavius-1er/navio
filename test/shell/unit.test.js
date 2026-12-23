import assert from "node:assert/strict";
import { test } from "node:test";
import { attachment, dispositionFor, fileName, isSaved } from "../../public/content/shell/downloads.js";
import { JointHistory, TabHistory } from "../../public/content/shell/history.js";
import { validIncoming } from "../../public/content/shell/protocol.js";
import { reportedUrl, webUrl } from "../../public/content/shell/util.js";

test("only http and https addresses are accepted", () => {
  assert.equal(webUrl("https://example.org"), "https://example.org/");
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "blob:https://a/b", "about:blank", "", null, 3, {}]) {
    assert.equal(webUrl(bad), null, String(bad));
  }
});

test("a very long address is shortened for the app", () => {
  assert.equal(reportedUrl(`https://a.test/p?q=${"x".repeat(9000)}#h`), "https://a.test/p");
  assert.equal(reportedUrl("https://a.test/p?q=1#h"), "https://a.test/p?q=1#h");
});

test("messages of the app are checked", () => {
  const ok = (type, data) => validIncoming({ navio: 1, type, ...data });
  assert.ok(ok("tab:create", { tabId: "a" }));
  assert.ok(ok("tab:navigate", { tabId: "a", url: "https://a.test/" }));
  assert.ok(ok("data:clear"));
  assert.ok(ok("tab:pause", { tabId: "a" }) && !ok("tab:pause"));
  assert.ok(!ok("tab:navigate", { tabId: "a" }));
  assert.ok(!ok("tab:navigate", { tabId: "a", url: "javascript:1" }));
  assert.ok(!ok("tab:navigate", { tabId: {}, url: "https://a.test/" }));
  assert.ok(!ok("toString"));
  assert.ok(!validIncoming({ type: "data:clear" }));
  assert.ok(!validIncoming(null));
});

test("history: the browser's traversal is used only when no other tab would move", () => {
  const joint = new JointHistory(), a = new TabHistory(joint), b = new TabHistory(joint);
  const keys = new Set(["a1", "a2", "b1", "b2"]);
  a.commit("a1", "1"); a.commit("a2", "2");
  assert.deepEqual(a.plan(-1, keys), { key: "a1", url: "1" });
  b.commit("b1", "x"); // a first page adds no step
  assert.deepEqual(a.plan(-1, keys), { key: "a1", url: "1" });
  b.commit("b2", "y");
  assert.deepEqual(a.plan(-1, keys), { url: "1" });
  assert.deepEqual(b.plan(-1, keys), { key: "b1", url: "x" });
  assert.equal(a.plan(1, keys), null);
  b.close();
  assert.deepEqual(a.plan(-1, keys), { key: "a1", url: "1" });
});

test("history: going back by loading again keeps the way forward", () => {
  const joint = new JointHistory(), a = new TabHistory(joint);
  a.commit("k1", "1"); a.commit("k2", "2");
  a.expect(-1); a.commit("k2", "1"); // the browser reuses the key of the replaced page
  assert.equal(a.index, 0);
  assert.deepEqual(a.plan(1, new Set(["k1", "k2"])), { url: "2" });
  a.commit("k3", "3"); // a new page removes the way forward
  assert.deepEqual(a.entries.map((e) => e.url), ["1", "3"]);
});

test("history: works without the Navigation API", () => {
  const a = new TabHistory(new JointHistory());
  a.commit(null, "1"); a.commit(null, "1"); a.commit(null, "2");
  assert.deepEqual(a.plan(-1, new Set()), { url: "1" });
});

test("files get a safe name from the real address", () => {
  const name = (path) => fileName(`https://a.test${path}`);
  assert.equal(name("/files/1Mb.dat?x=/evil"), "1Mb.dat");
  assert.equal(name("/r%C3%A9sum%C3%A9%20final.pdf"), "résumé final.pdf");
  assert.equal(name("/a/..%2F..%2Fetc%2Fpasswd"), "_.._etc_passwd");
  assert.equal(name("/x%5Cy%3A%22z%22%0D%0A.txt"), "x_y__z_.txt");
  assert.equal(name("/photo%E2%80%AEgpj.exe"), "photogpj.exe"); // right-to-left override
  assert.equal(name("/bad%E9.pdf"), "bad%E9.pdf");
  assert.equal(name("/con.txt"), "_con.txt");
  assert.equal(name("/"), "a.test");
  assert.equal(name(`/${"x".repeat(500)}.zip`).length, 120);
  assert.ok(name(`/${"x".repeat(500)}.zip`).endsWith(".zip"));
});

test("Content-Disposition is encoded, and a name given by the site is kept", () => {
  assert.equal(attachment("a b.zip"), `attachment; filename="a b.zip"; filename*=UTF-8''a%20b.zip`);
  assert.equal(attachment("é'(1)\"%.zip"), `attachment; filename="_'(1)__.zip"; filename*=UTF-8''%C3%A9%27%281%29%22%25.zip`);
  const at = "https://a.test/f.bin";
  assert.equal(dispositionFor(at, "application/octet-stream", 'attachment; filename="given.zip"'), null);
  assert.equal(dispositionFor(at, "text/html", "attachment"), attachment("f.bin"));
  assert.equal(dispositionFor(at, "application/zip", null), attachment("f.bin"));
  assert.equal(dispositionFor(at, "text/html; charset=utf-8", null), null);
  for (const type of ["text/plain", "image/png", "application/json", "application/ld+json", "image/svg+xml", "video/mp4", "", null]) assert.ok(!isSaved(type), String(type));
  for (const type of ["text/csv; charset=utf-8", "application/octet-stream", "application/zip", "image/tiff", "application/msword"]) assert.ok(isSaved(type), type);
});
