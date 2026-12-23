// Petit serveur de test : application (CSP stricte) et fausse coquille, sur deux origines.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const APP_ROOT = fileURLToPath(new URL("../../public/app/", import.meta.url));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".wasm": "application/wasm" };

export async function startServers({ appPort, contentPort }) {
  const appOrigin = `http://localhost:${appPort}`;
  const contentOrigin = `http://127.0.0.1:${contentPort}`;
  const csp = `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src ${contentOrigin}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

  const app = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, appOrigin);
    if (pathname === "/config.json") {
      res.setHeader("Content-Type", TYPES[".json"]);
      res.end(JSON.stringify({ contentOrigin, sourceUrl: "https://code.example/navio", abuseContact: "", version: "test" }));
      return;
    }
    const file = normalize(join(APP_ROOT, pathname === "/" ? "index.html" : pathname));
    try {
      if (!file.startsWith(APP_ROOT)) throw new Error("hors du dossier");
      const body = await readFile(file);
      res.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Content-Security-Policy": csp, "Cache-Control": "no-store" });
      res.end(body);
    } catch { res.writeHead(404).end(); }
  });

  const content = http.createServer(async (req, res) => {
    const name = { "/shell.html": "fake-shell.html", "/fake-shell.js": "fake-shell.js" }[new URL(req.url, contentOrigin).pathname];
    if (!name) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "Content-Type": TYPES[extname(name)], "Cache-Control": "no-store" });
    res.end(await readFile(new URL(name, import.meta.url)));
  });

  const listen = (server, port, host) => new Promise((resolve, reject) => server.once("error", reject).listen(port, host, resolve));
  await Promise.all([listen(app, appPort, "localhost"), listen(content, contentPort, "127.0.0.1")]);
  return { appOrigin, contentOrigin, close: () => { for (const s of [app, content]) { s.close(); s.closeAllConnections(); } } };
}
