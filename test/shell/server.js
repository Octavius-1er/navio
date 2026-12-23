// Test-only set-up: a fake app that records messages, the real content server, and a fixture site.
// The real server runs with its real checks; only its DNS and outgoing connections are replaced, so that
// http://site.test and http://other.test lead to test/shell/fixtures. A front proxy lets tests break things.
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import express from "express";
import { loadConfig } from "../../server/config.js";
import { startServers as startNavio } from "../../server/index.js";

const PUBLIC_IP = "93.184.215.14";
const fixtures = fileURLToPath(new URL("fixtures/", import.meta.url));

const APP = (contentOrigin) => `<!doctype html><meta charset="utf-8"><title>Fake app</title>
<style>html,body{margin:0;height:100%}iframe{width:100%;height:100%;border:0}</style>
<iframe id="shell" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
 allow="fullscreen; autoplay; encrypted-media; picture-in-picture; clipboard-write"></iframe>
<script>
window.log = [];
const frame = document.getElementById("shell"), origin = ${JSON.stringify(contentOrigin)};
addEventListener("message", (e) => {
  if (e.origin === origin && e.source === frame.contentWindow && e.data?.navio === 1) log.push(e.data);
});
window.send = (type, data) => frame.contentWindow.postMessage({ ...data, navio: 1, type }, origin);
frame.src = origin + "/shell.html";
</script>`;

const listen = (server, port) => new Promise((resolve, reject) => {
  server.once("error", reject).listen(port, "127.0.0.1", () => resolve(server.address().port));
});

/** Thirty seconds of silence. */
function tone() {
  const size = 8000 * 30, head = Buffer.alloc(44);
  head.write("RIFF"); head.writeUInt32LE(36 + size, 4); head.write("WAVEfmt ", 8); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24); head.writeUInt32LE(8000, 28); head.writeUInt16LE(1, 32); head.writeUInt16LE(8, 34); head.write("data", 36); head.writeUInt32LE(size, 40);
  return Buffer.concat([head, Buffer.alloc(size, 128)]);
}

/** `pages`: HTML by path, added by the tests. */
function createSite(pages) {
  const site = express();
  site.use((req, res, next) => (pages.has(req.path) ? res.send(`<!doctype html><meta charset="utf-8">${pages.get(req.path)}`) : next()));
  site.get("/slow", (req, res) => { setTimeout(() => res.send("<title>Slow page</title>slow"), Number(req.query.ms)); });
  site.get("/to/:url", (req, res) => res.redirect(req.params.url));
  site.get("/cookie", (req, res) => { res.cookie("seen", "1"); res.json({ cookie: req.headers.cookie ?? "" }); });
  site.get("/redirect", (req, res) => res.redirect("/one.html?redirected"));
  site.get("/nothing", (req, res) => res.status(204).end());
  site.get("/file", (req, res) => res.attachment("file.txt").send("file"));
  site.get("/text", (req, res) => res.type("text").send("plain text"));
  // Files, as sites really send them.
  site.get("/data.bin", (req, res) => res.type("application/octet-stream").send(Buffer.alloc(5000, 7)));
  site.get("/files/:name", (req, res) => res.type("application/zip").send("zip"));
  site.get("/referer", (req, res) => res.type("text").send(`${req.headers.referer} ${req.headers.cookie}`));
  site.get("/moved-file", (req, res) => res.redirect("/data.bin"));
  site.get("/moved-away", (req, res) => res.redirect("http://other.test/two.html"));
  site.get("/unnamed", (req, res) => res.set("Content-Disposition", "attachment").send("unnamed"));
  site.get("/table.csv", (req, res) => res.type("text/csv").send("a,b"));
  site.get("/odd", (req, res) => { res.removeHeader("X-Powered-By"); res.writeHead(200, { "Content-Type": "text/plain" }).end(Buffer.from([0, 1, 2, 3, 0, 255])); });
  site.get("/docs/r%C3%A9sum%C3%A9.pdf", (req, res) => res.type("application/pdf").send("%PDF-1.4 test"));
  site.get("/tone.wav", (req, res) => res.type("audio/wav").send(tone()));
  // Structures that Scramjet calls quirky, and a page that really has no doctype.
  site.get("/doctype/:kind", (req, res) => res.send({
    late: "<!-- note -->\n<!DOCTYPE html><html><head><title>late</title></head><body>x</body><div>after</div></html><p>end</p>",
    bare: "<!DOCTYPE html><title>bare</title><p>no html element</p>",
    none: "<title>none</title><p>no doctype</p>",
  }[req.params.kind]));
  site.get("/drop", (req, res) => { req.socket.destroy(); });
  site.get("/big", (req, res) => res.type("text").send("x".repeat(2 * 1024 * 1024)));
  site.post("/login", (req, res) => res.send("<title>Signed in</title>ok"));
  site.use(express.static(fixtures, { cacheControl: false }));
  return http.createServer(site);
}

/**
 * `knobs` can be changed while the servers run. `env` configures the real server.
 * `realApp`: serve public/app instead of the fake app.
 */
export async function startServers({ appPort, contentPort, env = {}, realApp = false }) {
  const appOrigin = `http://localhost:${appPort}`, contentOrigin = `http://127.0.0.1:${contentPort}`;
  const knobs = { refuseSockets: false, tokenLife: null, tokenAnswer: null, workerVersion: 1, tokens: 0, appPolicy: "same-origin-allow-popups" };
  const product = realApp ? await startNavio(loadConfig({ ROLE: "app", PORT: String(appPort), APP_ORIGIN: appOrigin, CONTENT_ORIGIN: contentOrigin })) : null;
  const app = http.createServer((req, res) => res.writeHead(200, {
    "Content-Type": "text/html", "Cross-Origin-Opener-Policy": knobs.appPolicy,
  }).end(APP(contentOrigin)));
  const pages = new Map(), site = createSite(pages);
  const sitePort = await listen(site, 0);

  const start = () => startNavio(loadConfig({
    ROLE: "content", PORT: "0", APP_ORIGIN: appOrigin, CONTENT_ORIGIN: contentOrigin, RELAY_TOKENS_PER_MINUTE: "1000", ...env,
  }), { dns: async () => [PUBLIC_IP], connect: () => net.connect({ host: "127.0.0.1", port: sitePort }) });
  let navio = await start();

  const front = http.createServer((req, res) => {
    if (req.url === "/relay-token") {
      knobs.tokens++;
      if (knobs.tokenAnswer) return res.writeHead(knobs.tokenAnswer.status, { "Content-Type": "application/json" }).end(JSON.stringify(knobs.tokenAnswer.body));
    }
    const inner = http.request({ host: "127.0.0.1", port: navio.contentPort, path: req.url, method: req.method, headers: { ...req.headers, "accept-encoding": "identity" } }, async (answer) => {
      const headers = { ...answer.headers };
      let change = null;
      if (req.url === "/relay-token" && knobs.tokenLife) change = (text) => JSON.stringify({ ...JSON.parse(text), expiresAt: Date.now() + knobs.tokenLife });
      if (req.url === "/sw.js" && knobs.workerVersion > 1 && answer.statusCode === 200) change = (text) => `${text}\n// version ${knobs.workerVersion}`;
      if (!change) { res.writeHead(answer.statusCode, headers); return answer.pipe(res); }
      delete headers["content-length"];
      res.writeHead(answer.statusCode, headers).end(change(Buffer.concat(await answer.toArray()).toString()));
    });
    inner.on("error", () => res.destroy());
    req.pipe(inner);
  });
  front.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    if (knobs.refuseSockets) return socket.destroy();
    const inner = net.connect(navio.contentPort, "127.0.0.1", () => {
      const lines = [`GET ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      inner.write(`${lines.join("\r\n")}\r\n\r\n`);
      inner.write(head);
      inner.pipe(socket).pipe(inner);
    });
    inner.on("error", () => socket.destroy());
    inner.on("close", () => socket.destroy());
    socket.on("close", () => inner.destroy());
  });
  await Promise.all([product ?? listen(app, appPort), listen(front, contentPort)]);
  return {
    appOrigin, contentOrigin, knobs, pages,
    site: "http://site.test",
    /** A real restart: sockets close with 1001 and, with a new secret, old tokens are refused. */
    async restart() {
      const old = navio;
      navio = await start();
      await old.close(100);
    },
    async close() {
      await product?.close(100);
      for (const server of [app, front, site]) { server.close(); server.closeAllConnections(); }
      await navio.close(100);
    },
  };
}
