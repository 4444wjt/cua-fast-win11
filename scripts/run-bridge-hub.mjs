#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getBridgePort } from "../src/contracts.mjs";
import { ensureBridgeHub } from "../src/bg-bridge-hub.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_DIR =
  process.env.CUA_FAST_EXTENSION_DIR?.trim() ||
  path.resolve(__dirname, "..", "extension");

async function main() {
  const hub = await ensureBridgeHub({
    port: getBridgePort(),
    extensionDir: EXTENSION_DIR,
    keepAlive: true,
  });

  if (hub.mode !== "leader") {
    console.log(
      JSON.stringify({ ok: true, mode: hub.mode, port: hub.port, action: "already_listening" }),
    );
    process.exit(0);
  }

  console.log(
    JSON.stringify({
      ok: true,
      mode: hub.mode,
      port: hub.port,
      extensionDir: EXTENSION_DIR,
      startedAt: new Date().toISOString(),
    }),
  );

  const keepAliveTimer = setInterval(() => {}, 60000);
  const shutdown = async () => {
    clearInterval(keepAliveTimer);
    try {
      await hub.close();
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(String(err?.stack || err));
  process.exit(1);
});
