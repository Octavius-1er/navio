// Starts Navio: the app origin (toolbar, vault) and the content origin (proxied sites, relay).
import { realpathSync } from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { createApp, createContent } from "./http.js";
import { Limits } from "./limits.js";
import { describeError, flushCounts, log } from "./log.js";
import { createRelay } from "./relay.js";

const SHUTDOWN_GRACE = 8_000;

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server, grace) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => server.closeAllConnections(), grace);
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
    server.closeIdleConnections();
  });
}

/**
 * Starts the servers for config.role. Port 0 picks a free port.
 * `relay` may replace {dns, connect}, for tests.
 */
export async function startServers(baseConfig = loadConfig(), relayOptions = {}) {
  const config = { ...baseConfig };
  const runsApp = config.role !== "content";
  const runsContent = config.role !== "app";
  const appServer = runsApp ? http.createServer() : null;
  const contentServer = runsContent ? http.createServer() : null;

  let appPort = null;
  let contentPort = null;
  try {
    if (appServer) appPort = await listen(appServer, config.port, config.host);
    if (contentServer) contentPort = await listen(contentServer, config.role === "both" ? config.contentPort : config.port, config.host);
  } catch (error) {
    appServer?.close();
    contentServer?.close();
    throw error;
  }
  // Different hostnames on purpose: they make the two origins different sites as well.
  config.appOrigin ??= `http://localhost:${appPort}`;
  config.contentOrigin ??= `http://127.0.0.1:${contentPort}`;

  let relay = null;
  let sweeper = null;
  if (contentServer) {
    const limits = new Limits(config.limits);
    relay = createRelay({ config, limits, ...relayOptions });
    sweeper = setInterval(() => { limits.sweep(); flushCounts(); }, 60_000).unref();
    contentServer.on("request", createContent(config, limits));
    contentServer.on("upgrade", relay.handleUpgrade);
  }
  appServer?.on("request", createApp(config));

  return {
    config,
    appPort,
    contentPort,
    async close(grace = SHUTDOWN_GRACE) {
      clearInterval(sweeper);
      relay?.close();
      await Promise.all([appServer, contentServer].filter(Boolean).map((server) => closeServer(server, grace)));
    },
  };
}

async function main() {
  const navio = await startServers();
  const { config, appPort, contentPort } = navio;
  log(`Navio ${config.version} (${config.role})`);
  if (appPort !== null) log(`app: ${config.appOrigin} (port ${appPort})`);
  if (contentPort !== null) log(`content: ${config.contentOrigin} (port ${contentPort})`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log("stopping");
    await navio.close();
    flushCounts();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  // A bug in one relayed stream must not end everybody's session.
  process.on("unhandledRejection", (error) => log(`unhandled rejection: ${describeError(error)}`));
  process.on("uncaughtException", (error) => {
    log(`uncaught exception: ${describeError(error)}`);
    process.exit(1);
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    // Configuration and port errors are written for whoever runs the server.
    console.error(`Navio cannot start: ${error.message}`);
    process.exit(1);
  });
}
