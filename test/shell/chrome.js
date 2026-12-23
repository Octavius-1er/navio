// Shared by the Chrome tests: one browser and one set of servers per test file.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";
import { startServers } from "./server.js";

export function setUp(ports) {
  const shared = { browser: null, servers: null };
  before(async () => {
    shared.servers = await startServers(ports);
    shared.browser = await chromium.launch({ channel: "chrome", headless: true }).catch(() => null);
  });
  after(async () => { await shared.browser?.close(); await shared.servers.close(); });

  /** An app page with its shell ready. */
  async function open(t, { context, ready = true, servers = shared.servers } = {}) {
    context ??= await shared.browser.newContext();
    t.after(() => context.close());
    const page = await context.newPage();
    if (process.env.DEBUG) page.on("console", (m) => console.log("  [console]", m.text().slice(0, 300)));
    await page.goto(servers.appOrigin);
    const app = {
      page, context,
      send: (type, data) => page.evaluate(([a, b]) => window.send(a, b), [type, data]),
      log: () => page.evaluate(() => window.log),
      clear: () => page.evaluate(() => { window.log.length = 0; }),
      async wait(type, match = {}, timeout = 10_000) {
        try {
          return await (await page.waitForFunction(([t, m]) => window.log.find((x) => x.type === t && Object.entries(m).every(([k, v]) => x[k] === v)),
            [type, match], { timeout })).jsonValue();
        } catch { assert.fail(`no ${type} ${JSON.stringify(match)} in ${JSON.stringify(await app.log())}`); }
      },
      /** The frame of the tab whose page has this path. */
      frame: (path) => page.frames().find((f) => {
        const [, inner] = /\/~\/sj\/\w+\/\w+\/([^?#]+)/.exec(f.url()) ?? [];
        return inner && decodeURIComponent(inner).endsWith(path) && f.parentFrame()?.url().includes("/shell.html");
      }),
      async go(tabId, path, create = true, site = servers.site) {
        if (create) { await app.send("tab:create", { tabId }); await app.send("tab:select", { tabId }); }
        await app.clear();
        await app.send("tab:navigate", { tabId, url: site + path });
        await app.wait("tab:loading", { tabId, loading: false });
        return app.frame(path);
      },
    };
    if (ready) await app.wait("ready", {}, 30_000);
    return app;
  }
  const browserTest = (name, fn) => test(name, { timeout: 90_000 }, async (t) => {
    if (!shared.browser) return t.skip("Chrome is missing");
    await fn(t);
  });
  return { browserTest, open, shared };
}
