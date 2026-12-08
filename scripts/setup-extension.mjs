import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRIDGE_HOST,
  getBridgePort,
  getBridgeStateDir,
  loadOrCreateBridgeSecret,
  syncExtensionBridgeConfig,
} from "../src/contracts.mjs";

function parseArgs(argv) {
  let extensionDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "extension",
  );
  let showSecret = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--show-secret") {
      showSecret = true;
    } else if (arg === "--extension-dir" && i + 1 < argv.length) {
      extensionDir = path.resolve(argv[++i]);
    } else if (arg.startsWith("--extension-dir=")) {
      extensionDir = path.resolve(arg.slice("--extension-dir=".length));
    }
  }

  return { extensionDir, showSecret };
}

function maskSecret(secret) {
  if (typeof secret !== "string" || secret.length < 12) return "***";
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

function main() {
  const { extensionDir, showSecret } = parseArgs(process.argv.slice(2));
  const stateDir = getBridgeStateDir();
  const port = getBridgePort();
  const { secret } = loadOrCreateBridgeSecret(stateDir);
  const configPath = syncExtensionBridgeConfig(extensionDir, {
    host: BRIDGE_HOST,
    port,
    secret,
  });

  if (!configPath) {
    console.error(
      JSON.stringify({
        ok: false,
        error: "extension_dir_missing",
        extensionDir,
      }),
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        port,
        stateDir,
        extensionDir,
        configPath,
        secret: showSecret ? secret : maskSecret(secret),
      },
      null,
      2,
    ),
  );
}

main();
