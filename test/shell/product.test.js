// The real app, shell and server together, driven through the toolbar. Only DNS and outgoing connections are replaced.
import assert from "node:assert/strict";
import { setUp } from "./chrome.js";

const { browserTest, shared } = setUp({ appPort: 4207, contentPort: 4208, realApp: true });

async function navio(t) {
  const context = await shared.browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(shared.servers.appOrigin);
  const tab = async (title) => {
    try { await page.locator("[role=tab][aria-selected=true]", { hasText: title }).waitFor({ timeout: 15_000 }); } catch {
      assert.fail(`no "${title}" but ${await page.locator("[role=tab]").allTextContents()}, status: ${await page.textContent("#status")}`);
    }
  };
  await page.fill("#start-input", `${shared.servers.site}/one.html`);
  await page.press("#start-input", "Enter");
  await tab("Page one");
  return {
    page, tab,
    async type(path) { await page.fill("#address", shared.servers.site + path); await page.press("#address", "Enter"); },
    frame: (path) => page.frames().find((f) => decodeURIComponent(f.url()).endsWith(`site.test${path}`)),
  };
}

for (const idle of [6000, 35_000]) { // Scramjet ignores restarts in its first seconds; browsers stop an idle worker after about 30
  browserTest(`browses on after ${idle / 1000} s of rest and a stopped service worker`, async (t) => {
    const { page, tab, type, frame } = await navio(t);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("ServiceWorker.enable");
    const states = [];
    cdp.on("ServiceWorker.workerVersionUpdated", ({ versions }) => states.push(...versions.map((v) => v.runningStatus)));
    const stop = async () => {
      states.length = 0;
      await cdp.send("ServiceWorker.stopAllWorkers");
      for (let i = 0; i < 30 && !states.includes("stopped"); i++) await page.waitForTimeout(100);
      assert.ok(states.includes("stopped"), "the worker is stopped");
    };
    await page.waitForTimeout(idle);
    await stop();
    await type("/two.html");
    await tab("Page two");
    await type("/one.html");
    await tab("Page one");
    await page.waitForTimeout(6000);
    await stop();
    await frame("/one.html").click("#next");
    await tab("Page two");
  });
}

browserTest("browses on after a restart of the relay", async (t) => {
  const { page, tab, type, frame } = await navio(t);
  await shared.servers.restart();
  await frame("/one.html").click("#next");
  await tab("Page two");
  await shared.servers.restart();
  await page.waitForTimeout(1500);
  await type("/one.html");
  await tab("Page one");
  await page.click("#back");
  await tab("Page two");
});
