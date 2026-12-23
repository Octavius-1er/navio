// What Navio adds to the documents of a tab, and to their requests. API: scramjet-controller/src/{index,inject}.ts.
import { dispositionFor, fileName, HeldFile, isAttachment, isPdf, pdfPage } from "./downloads.js";
import { describeError, errorResponse, SlowSite } from "./errors.js";
import { RelayDown } from "./relay.js";
import { watchForms } from "./forms.js";
import { watchLinks } from "./links.js";
import { watchShortcuts } from "./shortcuts.js";
import { withTimeout } from "./util.js";

const SITE_TIMEOUT = 45_000;

/**
 * Scramjet 2.1.0 puts its scripts ahead of the doctype when the structure of a page is unusual. Browsers then
 * use quirks mode, which breaks layouts (DuckDuckGo's image results ended up far below the screen).
 * Moves them after it, still ahead of anything the page can run. Fixed upstream after 2.1.0.
 */
export function keepDoctypeFirst(nodes) {
  let scripts = 0;
  while (nodes[scripts]?.attribs?.["scramjet-injected"]) scripts++;
  if (!scripts) return;
  let end = scripts;
  while (end < nodes.length && (["directive", "comment"].includes(nodes[end].type) || (nodes[end].type === "text" && !/[^ \t\n\f\r]/.test(nodes[end].data)))) end++;
  nodes.splice(0, end, ...nodes.slice(scripts, end), ...nodes.slice(0, scripts));
}

/** `openInApp(url)` gives the address of the app that opens `url`. */
export function createPlugin(tab, { openInApp, onShortcut }) {
  class NavioPlugin extends $scramjetController.ManagedPlugin {
    constructor() { super("navio", []); }

    install(frame) {
      super.install(frame);
      // Scramjet hides the Navigation API from pages: keep it for our own use before it does.
      this.tap(frame.hooks.init.pre, ({ window: win, isTopLevel }) => { if (isTopLevel) tab.navigation = win.navigation; });
      this.tap(frame.hooks.init.post, (context) => {
        try { this.enter(context); } catch (error) { console.error("Navio: page not watched", error); }
      });

      this.tap(frame.fetchHandler.hooks.rewriter.html.post, ({ handler, htmlcontext }) => { if (htmlcontext.loadScripts) keepDoctypeFirst(handler.root.children); });

      this.tap(frame.hooks.fetch.intercept, ({ request, parsed }, props) => {
        // A document outside any frame: a sign-in window opened by a page, or a page that left Navio
        // ("open in a new tab" in the browser's menu), which goes back to the app.
        if (parsed.destination === "document") {
          if (!tab.hasPopup()) {
            const headers = new $scramjet.ScramjetHeaders();
            headers.set("Location", openInApp(parsed.url.href));
            props.response = { body: "", status: 302, statusText: "Found", headers };
          }
        } else if (parsed.destination === "iframe" && !parsed.isIframe && !tab.saves.has(request.rawUrl.href)) tab.navigationRequest(request.rawUrl.href, parsed.url.href);
      });

      this.tap(frame.hooks.fetch.request, async ({ request, client }, props) => {
        tab.saves.asked(request.rawUrl.href, props.init);
        if (request.method !== "GET" || !tab.isMain(request.rawUrl.href)) return;
        props.earlyResponse = await withTimeout(client.fetch(props.url, props.init), SITE_TIMEOUT, new SlowSite("timeout"));
      });

      this.tap(frame.hooks.fetch.preresponse, ({ request }, { response }) => tab.saves.received(request.rawUrl.href, response));

      this.tap(frame.hooks.fetch.response, ({ request, parsed }, props) => {
        if (tab.saves.has(request.rawUrl.href)) return tab.saves.answer(request.rawUrl.href, parsed.url.href, props);
        const { status, headers } = props.response, main = tab.isMain(request.rawUrl.href);
        if ((parsed.destination === "iframe" || parsed.destination === "document") && !(status >= 300 && status < 400)) {
          const type = headers.get("content-type"), given = headers.get("content-disposition");
          if (main && status < 300 && isPdf(type) && !isAttachment(given)) {
            const page = new $scramjet.ScramjetHeaders(), name = fileName(parsed.url.href);
            page.set("Content-Type", "text/html; charset=utf-8");
            page.set("Cache-Control", "no-store");
            tab.hold(new HeldFile(name, props.response.body));
            props.response = { body: pdfPage(name), status: 200, statusText: "OK", headers: page };
          } else {
            // Without a name the browser would use the address of the proxy.
            const disposition = dispositionFor(parsed.url.href, type, given);
            if (disposition) headers.set("Content-Disposition", disposition);
          }
        }
        if (main) tab.navigationResponse(status, props.response.headers);
      });

      this.tap(frame.hooks.error.request, ({ rawrequest, error }, props) => {
        props.suppressError = true;
        if (!(error instanceof RelayDown)) console.warn("Navio: request failed:", error?.message);
        if (rawrequest.destination !== "iframe" && rawrequest.destination !== "document") return;
        const url = $scramjet.unrewriteUrl(rawrequest.rawUrl, frame.context);
        const message = describeError(error);
        props.setResponse = errorResponse(url, message);
        tab.saves.failed(new URL(rawrequest.rawUrl).href, url);
        if (tab.isMain(rawrequest.rawUrl)) tab.navigationFailed(url, message);
      });
    }

    enter({ window: win, client, isTopLevel }) {
      // Without this, cookie updates reach a page only once it is parsed, and requests wait for them.
      client.serviceWorker?.startMessages();
      const listen = (target, type, fn, capture = true) =>
        client.natives.call("EventTarget.prototype.addEventListener", target, type, fn, capture);

      watchShortcuts(win, listen, onShortcut); // first: a shortcut is not a gesture for the page
      watchLinks({ window: win, client }, tab, listen);
      client.Proxy("HTMLMediaElement.prototype.play", { apply(ctx) { tab.media.add(ctx.this); } });
      if (!isTopLevel) return;

      tab.entered(client);
      watchForms(win, listen, (data) => tab.formSubmitted(data), tab.memory);
      listen(win, "beforeunload", () => tab.leaving());
      const moved = () => tab.moved(client.url.href);
      listen(win, "hashchange", moved);
      listen(win, "popstate", moved);
      this.tap(client.hooks.lifecycle.navigate, ({ type }) => { if (type === "history") moved(); });
      // The page's own back and forward must not move the other tabs either (see history.js).
      client.Proxy("History.prototype.back", { apply(ctx) { ctx.return(undefined); tab.travel(-1); } });
      client.Proxy("History.prototype.forward", { apply(ctx) { ctx.return(undefined); tab.travel(1); } });
      client.Proxy("History.prototype.go", {
        apply(ctx) {
          const delta = Math.trunc(Number(ctx.args[0])) || 0;
          if (delta) { ctx.return(undefined); tab.travel(delta); }
        },
      });
    }
  }
  return new NavioPlugin();
}
