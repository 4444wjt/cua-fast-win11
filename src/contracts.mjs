import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BRIDGE_HOST = "127.0.0.1";
export const BRIDGE_DEFAULT_PORT = 17321;
export const EXTENSION_CONFIG_FILENAME = "bridge-config.json";
export const BRIDGE_SECRET_FILENAME = "bridge-secret.json";

export const STEP_ACTIONS = Object.freeze([
  "open_url",
  "switch_tab",
  "click",
  "type",
  "press_key",
  "wait_text",
  "read_text",
  "read_fields",
  "sleep",
  "close_tab",
  "native_uia",
  "upload_file",
]);

function getEnvCaseInsensitive(name) {
  if (process.env[name] !== undefined) return process.env[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

export function getBridgePort() {
  const raw = getEnvCaseInsensitive("CUA_FAST_BRIDGE_PORT")?.trim();
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
      return parsed;
    }
  }
  return BRIDGE_DEFAULT_PORT;
}

export function getBridgeStateDir() {
  const override = getEnvCaseInsensitive("CUA_FAST_STATE_DIR")?.trim();
  if (override) return path.resolve(override);
  const localAppData =
    getEnvCaseInsensitive("LOCALAPPDATA")?.trim() ||
    path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "cua-fast-win11");
}

function writeFileAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  let fd;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function loadOrCreateBridgeSecret(stateDir = getBridgeStateDir()) {
  const resolvedDir = path.resolve(stateDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const secretPath = path.join(resolvedDir, BRIDGE_SECRET_FILENAME);

  try {
    if (fs.existsSync(secretPath)) {
      const parsed = JSON.parse(fs.readFileSync(secretPath, "utf8"));
      if (parsed && typeof parsed.secret === "string" && /^[0-9a-f]{64}$/i.test(parsed.secret)) {
        return {
          host: BRIDGE_HOST,
          port: getBridgePort(),
          secret: parsed.secret.toLowerCase(),
        };
      }
    }
  } catch {}

  const secret = crypto.randomBytes(32).toString("hex");
  writeFileAtomic(
    secretPath,
    JSON.stringify(
      {
        host: BRIDGE_HOST,
        secret,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ) + "\n",
  );

  return {
    host: BRIDGE_HOST,
    port: getBridgePort(),
    secret,
  };
}

export function syncExtensionBridgeConfig(
  extensionDir,
  { host = BRIDGE_HOST, port = getBridgePort(), secret } = {},
) {
  if (!extensionDir) return null;
  const resolvedExtDir = path.resolve(extensionDir);
  let st;
  try {
    st = fs.lstatSync(resolvedExtDir);
  } catch {
    return null;
  }
  if (!st.isDirectory()) return null;

  const resolvedSecret =
    typeof secret === "string" && /^[0-9a-f]{64}$/i.test(secret)
      ? secret.toLowerCase()
      : loadOrCreateBridgeSecret().secret;
  const resolvedPort =
    Number.isInteger(port) && port > 0 && port <= 65535 ? port : BRIDGE_DEFAULT_PORT;

  const configPath = path.join(resolvedExtDir, EXTENSION_CONFIG_FILENAME);
  writeFileAtomic(
    configPath,
    JSON.stringify(
      {
        host,
        port: resolvedPort,
        token: resolvedSecret,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + "\n",
  );
  return configPath;
}
