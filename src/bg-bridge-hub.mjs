import { isUtf8 } from "node:buffer";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRIDGE_HOST,
  getBridgePort,
  getBridgeStateDir,
  loadOrCreateBridgeSecret,
  syncExtensionBridgeConfig,
} from "./contracts.mjs";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_WS_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const STAGED_FILE_TTL_MS = 10 * 60 * 1000;
const MAX_STAGED_CHUNK_BYTES = 8 * 1024 * 1024;
const TABS_CACHE_MS = 1500;
const HEARTBEAT_MS = 15000;
let peerAgent = null;
let peerHandles = 0;

function getPeerAgent() {
  if (!peerAgent) {
    peerAgent = new http.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });
    peerAgent.on("free", (socket) => {
      socket.unref?.();
    });
  }
  return peerAgent;
}
const MIME_TYPES_BY_EXT = {
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".md": "text/markdown; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
};

function inferMimeType(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return MIME_TYPES_BY_EXT[ext] || "application/octet-stream";
}

function safeEqualSecret(candidate, expected) {
  if (typeof candidate !== "string" || typeof expected !== "string" || expected.length === 0) {
    return false;
  }
  const candBuf = Buffer.from(candidate, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (candBuf.length !== expBuf.length) {
    crypto.timingSafeEqual(expBuf, expBuf);
    return false;
  }
  return crypto.timingSafeEqual(candBuf, expBuf);
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_HTTP_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error("Payload too large");
        err.statusCode = 413;
        err.code = "PAYLOAD_TOO_LARGE";
        reject(err);
        chunks.length = 0; // Drain the request so the caller can receive the 413.
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        err.code = "INVALID_JSON";
        reject(err);
      }
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = payloadBuf.length;
  const firstByte = 0x80 | (opcode & 0x0f);
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payloadBuf]);
}

function encodeCloseFrame(code = 1000, reason = "") {
  const reasonBuf = reason ? Buffer.from(reason, "utf8") : Buffer.alloc(0);
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  if (reasonBuf.length > 0) reasonBuf.copy(payload, 2);
  return encodeWsFrame(0x8, payload);
}

function isOriginAllowedForWs(req, allowTestClient) {
  const rawOrigin = req.headers.origin;
  const origin = typeof rawOrigin === "string" ? rawOrigin.trim() : "";

  if (/^https?:\/\//i.test(origin)) {
    return false;
  }
  if (/^(chrome-extension|extension):\/\/[^\s/]+$/i.test(origin)) {
    return true;
  }
  if (
    allowTestClient === true &&
    origin === "" &&
    req.headers["x-cua-internal-test"] === "1"
  ) {
    return true;
  }
  return false;
}

function detectBrowserName(ua) {
  const s = String(ua || "");
  if (/Edg\//i.test(s)) return "edge";
  if (/Chrome\//i.test(s)) return "chrome";
  return "unknown";
}

function isInternalBridgeTabUrl(url) {
  return /^(chrome|edge|devtools|chrome-extension|about):/i.test(String(url || "").trim());
}

function matchesBridgePattern(text, pattern) {
  if (!pattern) return true;
  const value = String(text || "");
  const raw = String(pattern);
  const regexLiteral = /^\/(.+)\/([gimsuy]*)$/.exec(raw);
  if (regexLiteral) {
    try {
      return new RegExp(regexLiteral[1], regexLiteral[2] || "i").test(value);
    } catch {
      return false;
    }
  }
  if (value.toLowerCase().includes(raw.toLowerCase())) {
    return true;
  }
  if (raw.includes("*") && !/[()[\]{}^$\\+|]|\.\*/.test(raw)) {
    const globRe = raw
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    try {
      if (new RegExp(globRe, "i").test(value)) return true;
    } catch {}
  }
  try {
    return new RegExp(raw, "i").test(value);
  } catch {
    return false;
  }
}

function compareSemver(a, b) {
  const pa = String(a || "0.0.0").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0").split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function isConnRefusedError(err) {
  if (!err) return false;
  if (err.code === "ECONNREFUSED" || err.cause?.code === "ECONNREFUSED") {
    return true;
  }
  if (Array.isArray(err.errors)) {
    return err.errors.some((item) => item?.code === "ECONNREFUSED");
  }
  return false;
}

function peerHttpRequest({ port, secret, method, apiPath, body, timeoutMs, active }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = { Authorization: `Bearer ${secret}` };
    if (payload !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: BRIDGE_HOST, port, path: apiPath, method, headers, agent: getPeerAgent() });
    req.on("socket", (socket) => {
      socket.ref?.();
    });
    active.add(req);
    const timer = setTimeout(() => {
      req.destroy(Object.assign(new Error("Peer request timeout"), { code: "ETIMEDOUT" }));
    }, Math.min(timeoutMs, 0x7fffffff));
    timer.unref();
    const finish = (err, value) => {
      clearTimeout(timer);
      active.delete(req);
      if (err) reject(err);
      else resolve(value);
    };
    req.on("error", (err) => {
      err.reusedSocket = req.reusedSocket;
      finish(err);
    });
    req.on("response", (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", (err) => finish(err));
      res.on("end", () => {
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          const parsed = raw ? JSON.parse(raw) : {};
          if (res.statusCode >= 400) {
            throw Object.assign(new Error(parsed?.error || `Peer HTTP ${res.statusCode}`), {
              statusCode: res.statusCode, response: parsed,
            });
          }
          finish(null, parsed);
        } catch (err) {
          finish(err);
        }
      });
    });
    req.end(payload);
  });
}

function tabScore(tabs, req) {
  if (Number.isInteger(req.tabId)) return tabs.some((t) => t?.id === req.tabId) ? 3 : 0;
  let score = 0;
  for (const tab of tabs) {
    if (!tab) continue;
    const url = tab.url && !isInternalBridgeTabUrl(tab.url) ? tab.url : tab.pendingUrl;
    if (!url || isInternalBridgeTabUrl(url) ||
        !matchesBridgePattern(url, req.urlPattern) || !matchesBridgePattern(tab.title, req.windowTitle)) continue;
    if (tab.active) return 2;
    score = 1;
  }
  return score;
}

async function createLeaderOrPeerHub(opts = {}, remainingPromotions = 1) {
  const stateDir = opts.stateDir !== undefined ? path.resolve(opts.stateDir) : getBridgeStateDir();
  const secret =
    typeof opts.secret === "string" && opts.secret.length > 0
      ? opts.secret
      : loadOrCreateBridgeSecret(stateDir).secret;
  const targetPort = opts.port !== undefined ? opts.port : getBridgePort();
  const extensionDir =
    opts.extensionDir !== undefined
      ? opts.extensionDir
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "extension");
  const keepAlive = opts.keepAlive === true;
  const allowTestClient = opts.allowTestClient === true;
  const defaultTimeoutMs =
    Number.isInteger(opts.requestTimeoutMs) && opts.requestTimeoutMs > 0
      ? opts.requestTimeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;

  const sockets = new Set();
  const pendingRpcs = new Map();
  const stagedFiles = new Map();
  const tabAffinity = new Map();
  let actualPort = targetPort;
  let closed = false;

  function invalidateTabs(entry) {
    entry.tabsCache = null;
    entry.tabsPending = null;
    entry.tabsGeneration++;
    for (const [id, owner] of tabAffinity) {
      if (owner.entryId === entry.id) tabAffinity.delete(id);
    }
  }

  function removeEntry(entry, reason) {
    if (entry.closed) return;
    entry.closed = true;
    sockets.delete(entry);
    invalidateTabs(entry);
    for (const id of entry.pendingIds) {
      const rpc = pendingRpcs.get(id);
      if (!rpc) continue;
      const fallback = rpc.fallback(reason);
      // After a write, loss of the connection leaves execution progress unknown.
      if (rpc.type === "exec_pipeline" && rpc.sent) fallback.fallbackToUia = false;
      settlePending(id, fallback);
    }
  }

  function evict(entry, reason = "extension_disconnected") {
    removeEntry(entry, reason);
    entry.socket.destroy();
  }

  function healthy(entry, now = Date.now()) {
    if (entry.closed) return false;
    if (entry.socket.destroyed || !entry.socket.writable || entry.socket.readableEnded ||
        (entry.pingAt && now - entry.pingAt >= HEARTBEAT_MS) ||
        now - entry.lastSeenAt > 3 * HEARTBEAT_MS) {
      evict(entry);
      return false;
    }
    return true;
  }

  function getHealthyEntries() {
    const now = Date.now();
    return Array.from(sockets).filter((entry) => healthy(entry, now))
      .reverse().sort((a, b) => compareSemver(b.version, a.version));
  }

  function writeFrame(entry, frame) {
    if (!healthy(entry)) return false;
    try {
      entry.socket.write(frame, (err) => { if (err) evict(entry); });
      return true; // write(false) signals backpressure, not a failed write.
    } catch {
      evict(entry);
      return false;
    }
  }

  function settlePending(id, value) {
    const pending = pendingRpcs.get(id);
    if (!pending) return;
    pendingRpcs.delete(id);
    pending.entry.pendingIds.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(value);
  }

  function dispatchRpcToEntry(entry, type, payload, timeoutMs, fallbackPayload) {
    if (!entry) {
      return Promise.resolve(fallbackPayload("no_extension_connected"));
    }

    const id = crypto.randomUUID();
    const text = JSON.stringify(payload !== undefined ? { id, type, payload } : { id, type });
    if (Buffer.byteLength(text) > MAX_WS_FRAME_BYTES) return Promise.resolve(fallbackPayload("frame_too_large"));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        settlePending(id, fallbackPayload("bridge_timeout"));
      }, Math.min(timeoutMs, 0x7fffffff));
      const rpc = { resolve, timer, entry, type, fallback: fallbackPayload, sent: false };
      entry.pendingIds.add(id);
      pendingRpcs.set(id, rpc);
      rpc.sent = writeFrame(entry, encodeWsFrame(0x1, text));
      if (!rpc.sent) settlePending(id, fallbackPayload("extension_disconnected"));
    });
  }

  async function getStatus() {
    const extensions = [];
    for (const entry of sockets) {
      if (healthy(entry)) {
        extensions.push({
          id: entry.id,
          extensionId: entry.extensionId,
          browser: detectBrowserName(entry.userAgent),
          userAgent: entry.userAgent,
          version: entry.version,
          connectedAt: entry.connectedAt,
          lastSeenAt: new Date(entry.lastSeenAt).toISOString(),
        });
      }
    }
    return {
      ok: true,
      mode: "leader",
      port: actualPort,
      connectedExtensions: extensions.length,
      extensions,
    };
  }

  function fetchTabs(entry, timeoutMs) {
    if (entry.tabsPending) return entry.tabsPending;
    const generation = entry.tabsGeneration;
    const pending = dispatchRpcToEntry(entry, "list_tabs", undefined, timeoutMs,
      (reason) => ({ ok: false, reason, tabs: [] })).then((res) => {
      if (entry.tabsGeneration === generation && res?.ok && Array.isArray(res.tabs)) {
        entry.tabsCache = { tabs: res.tabs, fetchedAt: Date.now() };
      }
      return res;
    }).finally(() => {
      if (entry.tabsPending === pending) entry.tabsPending = null;
    });
    entry.tabsPending = pending;
    return pending;
  }

  async function rankCandidates(entries, req, allowCache) {
    const now = Date.now();
    let usedCache = false;
    const ranked = await Promise.all(entries.map(async (entry) => {
      let tabs;
      if (allowCache && entry.tabsCache && now - entry.tabsCache.fetchedAt < TABS_CACHE_MS) {
        usedCache = true;
        tabs = entry.tabsCache.tabs;
      } else {
        const res = await fetchTabs(entry, 1200);
        tabs = Array.isArray(res?.tabs) ? res.tabs : [];
      }
      return { entry, score: tabScore(tabs, req) };
    }));
    ranked.sort((a, b) => b.score - a.score);
    if (usedCache && !ranked[0]?.score) return rankCandidates(entries, req, false);
    return { entries: ranked.map((item) => item.entry), usedCache };
  }

  async function listTabs() {
    const healthy = getHealthyEntries();
    if (healthy.length === 0) {
      return { ok: false, reason: "no_extension_connected", tabs: [] };
    }
    const perEntry = await Promise.all(
      healthy.map(async (entry) => {
        const res = await fetchTabs(entry, Math.min(defaultTimeoutMs, 4000));
        const browser = detectBrowserName(entry.userAgent);
        const extensionVersion = entry.version || null;
        return {
          ok: Boolean(res?.ok),
          reason: res?.reason,
          tabs: Array.isArray(res?.tabs)
            ? res.tabs.map((t) => ({ ...t, browser, extensionVersion }))
            : [],
        };
      }),
    );
    const tabs = [];
    for (const r of perEntry) tabs.push(...r.tabs);
    const anyOk = perEntry.some((r) => r.ok);
    return anyOk
      ? { ok: true, tabs }
      : { ok: false, reason: perEntry[0]?.reason || "list_tabs_failed", tabs: [] };
  }

  async function execPipeline(req = {}) {
    let timeoutMs =
      Number.isInteger(req?.timeoutMs) && req.timeoutMs > 0
        ? req.timeoutMs
        : defaultTimeoutMs;
    const mkFallback = (reason, browser = "unknown") => ({
      browser,
      ok: false,
      fallbackToUia: reason !== "bridge_timeout",
      reason,
      completedSteps: 0,
      steps: [],
      reads: {},
    });
    let candidates = getHealthyEntries();
    if (typeof req?.browser === "string" && req.browser.trim()) {
      const wantedBrowser = req.browser.trim().toLowerCase();
      candidates = candidates.filter((e) => detectBrowserName(e.userAgent) === wantedBrowser);
    }
    if (typeof req?.extensionId === "string" && req.extensionId.trim()) {
      const wantedExt = req.extensionId.trim();
      candidates = candidates.filter((e) => e.extensionId === wantedExt);
    }
    if (candidates.length === 0) {
      return mkFallback("no_extension_connected");
    }

    const hasTarget = Number.isInteger(req.tabId) || Boolean(req.urlPattern || req.windowTitle);
    const rawSteps = Array.isArray(req.steps) ? req.steps : [];
    const changesTabs = rawSteps.some((step) => step?.action === "open_url" || step?.action === "close_tab");
    let cachedRoute = false;
    if (candidates.length > 1 && hasTarget) {
      const owner = tabAffinity.get(req.tabId);
      const preferred = owner && candidates.find((entry) => entry.id === owner.entryId);
      if (preferred) {
        candidates = [preferred, ...candidates.filter((entry) => entry !== preferred)];
        cachedRoute = true;
      } else {
        const first = rawSteps[0];
        const canCache = first?.action !== "open_url" && !(first?.action === "close_tab" && first.urlPattern);
        const ranked = await rankCandidates(candidates, req, canCache);
        candidates = ranked.entries;
        cachedRoute = ranked.usedCache;
      }
    }
    const initialBrowser = detectBrowserName(candidates[0]?.userAgent);

    const mintedTickets = [];
    try {
      const now = Date.now();
      for (const [tk, info] of stagedFiles.entries()) {
        if (!info || info.expiresAt < now) stagedFiles.delete(tk);
      }

      const preparedSteps = [];
      let totalUploadBytes = 0;

      for (const rawStep of rawSteps) {
        if (rawStep && rawStep.action === "upload_file") {
          const candidatePaths = Array.isArray(rawStep.filePaths)
            ? rawStep.filePaths
            : Array.isArray(rawStep.files)
              ? rawStep.files
              : rawStep.filePath
                ? [rawStep.filePath]
                : [];
          if (candidatePaths.length === 0) {
            return { ...mkFallback("upload_file_missing_path", initialBrowser), fallbackToUia: false };
          }
          const stagedList = [];
          for (const rawPath of candidatePaths) {
            const absPath = path.resolve(String(rawPath || ""));
            let st;
            try {
              st = await fs.promises.stat(absPath);
            } catch {
              return { ...mkFallback(`upload_file_not_found:${absPath}`, initialBrowser), fallbackToUia: false };
            }
            if (!st.isFile()) {
              return { ...mkFallback(`upload_file_not_file:${absPath}`, initialBrowser), fallbackToUia: false };
            }
            const ticket = crypto.randomBytes(24).toString("hex");
            const fileName = path.basename(absPath);
            const mimeType = inferMimeType(absPath);
            const lastModified = Math.round(st.mtimeMs || Date.now());
            stagedFiles.set(ticket, {
              filePath: absPath,
              fileName,
              mimeType,
              size: st.size,
              mtimeMs: st.mtimeMs,
              dev: st.dev,
              ino: st.ino,
              lastModified,
              expiresAt: Date.now() + STAGED_FILE_TTL_MS,
            });
            mintedTickets.push(ticket);
            totalUploadBytes += st.size;
            stagedList.push({ ticket, fileName, mimeType, size: st.size, lastModified });
          }
          const cloned = { ...rawStep, stagedFiles: stagedList };
          delete cloned.filePath;
          delete cloned.filePaths;
          delete cloned.files;
          preparedSteps.push(cloned);
        } else {
          preparedSteps.push(rawStep);
        }
      }

      if (totalUploadBytes > 0) {
        timeoutMs = Math.max(
          timeoutMs,
          30000 + Math.ceil(totalUploadBytes / (4 * 1024 * 1024)) * 1500,
        );
      }

      const rpcReq = { ...req, steps: preparedSteps };
      let lastRes;
      for (let i = 0; i < candidates.length; i++) {
        const entry = candidates[i];
        const browser = detectBrowserName(entry.userAgent);
        if (!healthy(entry)) continue;
        if (changesTabs) invalidateTabs(entry);
        const generation = entry.tabsGeneration;
        const reply = await dispatchRpcToEntry(entry, "exec_pipeline", rpcReq, timeoutMs,
          (reason) => mkFallback(reason, browser));
        if (changesTabs) invalidateTabs(entry); // Also discard probes made during the mutation.
        if (!reply || typeof reply.ok !== "boolean") {
          return { ...mkFallback("invalid_extension_result", browser), fallbackToUia: false };
        }
        lastRes = { ...reply, browser };
        if (reply.ok) {
          const id = Number.isInteger(reply.tabId) ? reply.tabId : req.tabId;
          if (Number.isInteger(id) && !changesTabs && !entry.closed && entry.tabsGeneration === generation) {
            tabAffinity.set(id, { entryId: entry.id, updatedAt: Date.now() });
          }
          return lastRes;
        }
        const targetMiss = /^(?:tab_not_found|tab_resolution_failed|no_ready_web_tab|no tab with id)\b/i
          .test(String(reply.reason || ""));
        if (!targetMiss || (!hasTarget && reply.reason !== "no_ready_web_tab") ||
            reply.completedSteps !== 0 || !Array.isArray(reply.steps) || reply.steps.length) return lastRes;
        invalidateTabs(entry);
        if (cachedRoute) {
          const remaining = candidates.slice(i + 1).filter((other) => healthy(other));
          if (!remaining.length) break;
          const ranked = await rankCandidates(remaining, req, false);
          candidates = [entry, ...ranked.entries]; // One fresh, side-effect-free resolution retry.
          i = 0;
          cachedRoute = false;
        }
      }
      return lastRes || mkFallback("no_extension_connected");
    } finally {
      for (const tk of mintedTickets) {
        stagedFiles.delete(tk);
      }
    }
  }

  async function reloadExtensions() {
    const healthy = getHealthyEntries();
    if (healthy.length === 0) {
      return { ok: false, reloading: false, reloaded: 0, reason: "no_extension_connected", results: [] };
    }
    const results = await Promise.all(
      healthy.map(async (entry) => {
        const res = await dispatchRpcToEntry(
          entry,
          "reload_extension",
          undefined,
          1500,
          (reason) => ({ ok: false, reason }),
        );
        return {
          extensionId: entry.extensionId,
          browser: detectBrowserName(entry.userAgent),
          version: entry.version,
          ...res,
        };
      }),
    );
    const reloaded = results.filter((r) => r.ok).length;
    return {
      ok: reloaded > 0,
      reloading: reloaded > 0,
      reloaded,
      results,
    };
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url || "/", `http://${BRIDGE_HOST}`); }
    catch { sendJson(res, 400, { ok: false, error: "invalid_url" }); return; }

    if (req.headers.origin !== undefined) {
      const isExtStagedFetch =
        req.method === "GET" &&
        url.pathname === "/api/staged-file" &&
        /^(chrome-extension|extension):\/\/[^\s/]+$/i.test(String(req.headers.origin || "").trim());
      if (!isExtStagedFetch) {
        sendJson(res, 403, { ok: false, error: "origin_forbidden" });
        return;
      }
    }

    const authHeader = req.headers.authorization;
    const match = typeof authHeader === "string" ? /^Bearer\s+(.+)$/i.exec(authHeader) : null;
    const token = match ? match[1].trim() : "";
    if (!safeEqualSecret(token, secret)) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      sendJson(res, 200, await getStatus());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/tabs") {
      sendJson(res, 200, await listTabs());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/staged-file") {
      const ticket = url.searchParams.get("ticket") || "";
      const entry = stagedFiles.get(ticket);
      if (!entry || entry.expiresAt < Date.now()) {
        if (entry) stagedFiles.delete(ticket);
        sendJson(res, 404, { ok: false, error: "staged_file_not_found" });
        return;
      }
      const offset = Number(url.searchParams.get("offset") || "0");
      const requestedLen = Number(url.searchParams.get("length") || String(MAX_STAGED_CHUNK_BYTES));
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 || offset > entry.size ||
        !Number.isSafeInteger(requestedLen) ||
        requestedLen < 0 ||
        requestedLen > MAX_STAGED_CHUNK_BYTES
      ) {
        sendJson(res, 400, { ok: false, error: "invalid_byte_range" });
        return;
      }
      const readLen = Math.min(requestedLen, entry.size - offset);
      let file;
      try {
        file = await fs.promises.open(entry.filePath, "r");
        const st = await file.stat();
        if (st.size !== entry.size || st.mtimeMs !== entry.mtimeMs || st.dev !== entry.dev || st.ino !== entry.ino) {
          throw new Error("staged_file_changed");
        }
        const buf = Buffer.allocUnsafe(readLen);
        let used = 0;
        while (used < readLen) {
          const { bytesRead } = await file.read(buf, used, readLen - used, offset + used);
          if (!bytesRead) throw new Error("staged_file_changed");
          used += bytesRead;
        }
        if (stagedFiles.get(ticket) !== entry || entry.expiresAt <= Date.now()) {
          sendJson(res, 404, { ok: false, error: "staged_file_not_found" });
        } else if (!res.destroyed) {
          res.writeHead(200, {
            "Content-Type": "application/octet-stream", "Content-Length": buf.length, "Cache-Control": "no-store",
          });
          res.end(buf);
        }
      } catch (err) {
        sendJson(res, err?.code === "ENOENT" ? 404 : 409, { ok: false, error: "staged_file_unavailable" });
      } finally {
        if (file) await file.close();
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/exec") {
      try {
        const body = await readJsonBody(req, MAX_HTTP_BODY_BYTES);
        const result = await execPipeline(body);
        sendJson(res, 200, result);
      } catch (err) {
        const statusCode = err?.statusCode || 400;
        sendJson(res, statusCode, { ok: false, error: err?.message || "bad_request" });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/reload") {
      sendJson(res, 200, await reloadExtensions());
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found" });
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    let url;
    try { url = new URL(req.url || "/", `http://${BRIDGE_HOST}`); }
    catch { socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); return; }
    if (url.pathname !== "/ws") {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    if (!isOriginAllowedForWs(req, allowTestClient)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const token = url.searchParams.get("token") || "";
    if (!safeEqualSecret(token, secret)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const upgradeHeader = String(req.headers.upgrade || "").toLowerCase();
    const wsKey = req.headers["sec-websocket-key"];
    if (req.method !== "GET" || upgradeHeader !== "websocket" || req.headers["sec-websocket-version"] !== "13" ||
        typeof wsKey !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(wsKey)) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const acceptKey = crypto
      .createHash("sha1")
      .update(wsKey.trim() + WS_MAGIC_GUID)
      .digest("base64");

    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${acceptKey}`,
        "",
        "",
      ].join("\r\n"),
    );

    if (!keepAlive) {
      socket.unref?.();
    }

    const entry = {
      id: crypto.randomUUID(),
      socket,
      extensionId: null,
      userAgent: null,
      version: null,
      connectedAt: new Date().toISOString(),
      lastSeenAt: Date.now(),
      pingAt: 0,
      closed: false,
      pendingIds: new Set(),
      tabsCache: null,
      tabsPending: null,
      tabsGeneration: 0,
    };
    sockets.add(entry);

    function closeFrame(code, reason = "") {
      removeEntry(entry, "extension_disconnected");
      if (socket.writable && !socket.destroyed) socket.end(encodeCloseFrame(code, reason), () => socket.destroy());
      else socket.destroy();
    }

    function handleTextMessage(payload) {
      if (!isUtf8(payload)) { closeFrame(1007, "Invalid UTF-8"); return; }
      let msg;
      try {
        msg = JSON.parse(payload.toString("utf8"));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "hello") {
        if (typeof msg.extensionId === "string") entry.extensionId = msg.extensionId;
        if (typeof msg.userAgent === "string") entry.userAgent = msg.userAgent;
        if (typeof msg.version === "string") entry.version = msg.version;
        return;
      }

      if (msg.type === "ping") {
        writeFrame(entry, encodeWsFrame(1, JSON.stringify({
          type: "pong", ...(msg.id !== undefined ? { id: msg.id } : {}), ts: Date.now(),
        })));
        return;
      }

      if (msg.type === "result" && pendingRpcs.get(msg.id)?.entry === entry) {
        settlePending(msg.id, msg.payload !== undefined ? msg.payload : msg);
      }
    }

    // Keep at most one incomplete frame and one bounded fragmented message. TCP chunks
    // can end anywhere, including inside a length, mask, or UTF-8 code point.
    const header = Buffer.allocUnsafe(14);
    let headerUsed = 0, headerNeed = 2, frame = null;
    let fragmentOpcode = 0, fragmentBytes = 0, fragments = Buffer.alloc(0);

    function deliver(op, fin, payload) {
      entry.lastSeenAt = Date.now();
      if (op === 8) {
        const code = payload.length >= 2 ? payload.readUInt16BE() : 1000;
        if (payload.length === 1 || (code < 1000 || (code >= 1016 && code < 3000) || code >= 5000 ||
            [1004, 1005, 1006, 1015].includes(code))) return closeFrame(1002);
        if (!isUtf8(payload.subarray(2))) return closeFrame(1007);
        return closeFrame(code);
      }
      if (op === 9) { writeFrame(entry, encodeWsFrame(10, payload)); return; }
      if (op === 10) { entry.pingAt = 0; return; }
      if (op && fin) {
        if (op === 1) handleTextMessage(payload);
        return;
      }
      if (op) fragmentOpcode = op;
      const size = fragmentBytes + payload.length;
      if (fragmentOpcode === 1) {
        if (size > fragments.length) {
          const next = Buffer.allocUnsafe(Math.min(MAX_WS_FRAME_BYTES, Math.max(size, 256, fragments.length * 2)));
          fragments.copy(next, 0, 0, fragmentBytes);
          fragments = next;
        }
        payload.copy(fragments, fragmentBytes);
      }
      fragmentBytes = size;
      if (fin) {
        if (fragmentOpcode === 1) handleTextMessage(fragments.subarray(0, size));
        fragments = Buffer.alloc(0);
        fragmentBytes = fragmentOpcode = 0;
      }
    }

    function consumeFrames(chunk) {
      let pos = 0;
      while (!entry.closed && pos < chunk.length) {
        if (!frame) {
          const n = Math.min(headerNeed - headerUsed, chunk.length - pos);
          chunk.copy(header, headerUsed, pos, pos + n);
          pos += n;
          headerUsed += n;
          if (headerUsed < headerNeed) return;
          const op = header[0] & 15, fin = Boolean(header[0] & 128), short = header[1] & 127;
          if (headerNeed === 2) {
            if ((header[0] & 112) || !(header[1] & 128) || ![0, 1, 2, 8, 9, 10].includes(op) ||
                (op >= 8 && (!fin || short > 125)) ||
                (op === 0 && !fragmentOpcode) || ((op === 1 || op === 2) && fragmentOpcode)) {
              return closeFrame(1002, "Invalid frame");
            }
            headerNeed = 6 + (short === 126 ? 2 : short === 127 ? 8 : 0);
            continue;
          }
          const size = short === 126 ? header.readUInt16BE(2) :
            short === 127 ? Number(header.readBigUInt64BE(2)) : short;
          if (size > MAX_WS_FRAME_BYTES || (op === 0 && size + fragmentBytes > MAX_WS_FRAME_BYTES)) {
            return closeFrame(1009, "Message too large");
          }
          if ((short === 126 && size < 126) || (short === 127 && size <= 65535)) return closeFrame(1002);
          frame = { op, fin, size, used: 0, data: null };
        }
        const n = Math.min(frame.size - frame.used, chunk.length - pos);
        if (frame.used === 0 && n === frame.size) {
          frame.data = chunk.subarray(pos, pos + n);
        } else if (n) {
          frame.data ??= Buffer.allocUnsafe(frame.size);
          chunk.copy(frame.data, frame.used, pos, pos + n);
        }
        frame.used += n;
        pos += n;
        if (frame.used !== frame.size) return;
        const mask = headerNeed - 4;
        for (let i = 0; i < frame.size; i++) frame.data[i] ^= header[mask + (i & 3)];
        deliver(frame.op, frame.fin, frame.data);
        frame = null;
        headerUsed = 0;
        headerNeed = 2;
      }
    }

    socket.on("end", () => evict(entry));
    socket.on("close", () => removeEntry(entry, "extension_disconnected"));
    socket.on("error", () => evict(entry));
    socket.on("data", consumeFrames);
    if (head?.length) consumeFrames(head);
  });

  const listenResult = await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      if (err && err.code === "EADDRINUSE" && targetPort > 0) {
        try {
          server.close();
        } catch {}
        resolve({ inUse: true });
        return;
      }
      reject(err);
    };

    const onListening = () => {
      server.removeListener("error", onError);
      resolve({ inUse: false });
    };

    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(targetPort, BRIDGE_HOST);
  });

  if (!listenResult.inUse) {
    const addr = server.address();
    actualPort = typeof addr === "object" && addr ? addr.port : targetPort;

    if (!keepAlive) {
      server.unref();
    }

    try {
      if (extensionDir && !syncExtensionBridgeConfig(extensionDir, { host: BRIDGE_HOST, port: actualPort, secret })) {
        throw new Error("extension_dir_missing");
      }
    } catch (err) {
      await new Promise((resolve) => server.close(resolve));
      throw err;
    }

    const heartbeat = setInterval(() => {
      const now = Date.now();
      for (const entry of sockets) {
        if (healthy(entry, now) && !entry.pingAt && now - entry.lastSeenAt >= HEARTBEAT_MS) {
          entry.pingAt = now;
          writeFrame(entry, encodeWsFrame(9));
        }
      }
    }, HEARTBEAT_MS);
    heartbeat.unref();

    return {
      mode: "leader",
      port: actualPort,
      secret,
      getStatus,
      listTabs,
      execPipeline,
      reloadExtensions,
      async close() {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        stagedFiles.clear();
        tabAffinity.clear();
        for (const entry of sockets) evict(entry, "hub_closed");
        const done = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections?.();
        await done;
      },
    };
  }

  let promotedLeader = null;
  let promotionInFlight = null;
  const active = new Set();
  peerHandles++;

  const peerHandle = {
    mode: "peer",
    port: targetPort,
    secret,
    async getStatus() {
      if (promotedLeader) return promotedLeader.getStatus();
      return callWithAutoPromote(
        () =>
          peerHttpRequest({
            active, port: targetPort,
            secret,
            method: "GET",
            apiPath: "/api/status",
            timeoutMs: 5000,
          }),
        (leader) => leader.getStatus(),
        true,
      );
    },
    async listTabs() {
      if (promotedLeader) return promotedLeader.listTabs();
      return callWithAutoPromote(
        () =>
          peerHttpRequest({
            active, port: targetPort,
            secret,
            method: "GET",
            apiPath: "/api/tabs",
            timeoutMs: defaultTimeoutMs + 2000,
          }),
        (leader) => leader.listTabs(),
        true,
      );
    },
    async execPipeline(req = {}) {
      if (promotedLeader) return promotedLeader.execPipeline(req);
      let reqTimeout =
        Number.isInteger(req?.timeoutMs) && req.timeoutMs > 0
          ? req.timeoutMs
          : defaultTimeoutMs;
      if (Array.isArray(req?.steps) && req.steps.some((s) => s?.action === "upload_file")) {
        reqTimeout = Math.max(reqTimeout, 120000);
      }
      return callWithAutoPromote(
        () =>
          peerHttpRequest({
            active, port: targetPort,
            secret,
            method: "POST",
            apiPath: "/api/exec",
            body: req,
            timeoutMs: reqTimeout + 2000,
          }),
        (leader) => leader.execPipeline(req),
      );
    },
    async reloadExtensions() {
      if (promotedLeader) return promotedLeader.reloadExtensions();
      return callWithAutoPromote(
        () =>
          peerHttpRequest({
            active, port: targetPort,
            secret,
            method: "POST",
            apiPath: "/api/reload",
            timeoutMs: 6000,
          }),
        (leader) => leader.reloadExtensions(),
      );
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const req of active) req.destroy(new Error("hub_closed"));
      if (--peerHandles <= 0) {
        peerHandles = 0;
        if (peerAgent) {
          peerAgent.destroy();
          peerAgent = null;
        }
      }
      if (promotionInFlight) await promotionInFlight.catch(() => {});
      await promotedLeader?.close();
    },
  };

  async function promoteOnce() {
    if (promotedLeader) return promotedLeader;
    if (remainingPromotions <= 0) {
      const err = new Error("Peer promotion retry limit reached");
      err.code = "ECONNREFUSED";
      throw err;
    }
    if (!promotionInFlight) {
      promotionInFlight = (async () => {
        const nextHandle = await createLeaderOrPeerHub(
          { ...opts, port: targetPort, stateDir, secret, extensionDir },
          remainingPromotions - 1,
        );
        promotedLeader = nextHandle;
        peerHandle.mode = nextHandle.mode;
        peerHandle.port = nextHandle.port;
        return nextHandle;
      })().finally(() => {
        promotionInFlight = null;
      });
    }
    return promotionInFlight;
  }

  async function callWithAutoPromote(peerFn, leaderFn, readOnly = false) {
    if (closed) throw new Error("hub_closed");
    try {
      return await peerFn();
    } catch (err) {
      if (!closed && readOnly && err.reusedSocket && err.code === "ECONNRESET") {
        return callWithAutoPromote(peerFn, leaderFn);
      }
      if (closed || !isConnRefusedError(err) || remainingPromotions <= 0) {
        throw err;
      }
      const nextHandle = await promoteOnce();
      return leaderFn(nextHandle);
    }
  }

  return peerHandle;
}

export async function ensureBridgeHub(opts = {}) {
  return createLeaderOrPeerHub(opts, 1);
}
