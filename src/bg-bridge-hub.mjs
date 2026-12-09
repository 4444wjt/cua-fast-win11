import crypto from "node:crypto";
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
        req.destroy();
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

function peerHttpRequest({ port, secret, method, apiPath, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const payloadStr = body !== undefined ? JSON.stringify(body) : null;
    const headers = {
      Authorization: `Bearer ${secret}`,
      Connection: "close",
    };
    if (payloadStr !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = Buffer.byteLength(payloadStr);
    }

    const req = http.request(
      {
        host: BRIDGE_HOST,
        port,
        path: apiPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = raw ? JSON.parse(raw) : {};
            if (res.statusCode && res.statusCode >= 400) {
              const err = new Error(parsed.error || `Peer HTTP ${res.statusCode}`);
              err.statusCode = res.statusCode;
              err.response = parsed;
              reject(err);
              return;
            }
            resolve(parsed);
          } catch (parseErr) {
            reject(parseErr);
          }
        });
      },
    );

    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        const err = new Error("Peer request timeout");
        err.code = "ETIMEDOUT";
        req.destroy(err);
      });
    }

    req.on("error", reject);
    if (payloadStr !== null) {
      req.write(payloadStr);
    }
    req.end();
  });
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
  let actualPort = targetPort;
  let closed = false;

  function getHealthyEntries() {
    const entries = Array.from(sockets).filter(
      (entry) => !entry.closed && !entry.socket.destroyed && entry.socket.writable,
    );
    return entries.reverse().sort((a, b) => compareSemver(b.version, a.version));
  }

  function sendWsJson(entry, obj) {
    if (entry.closed || entry.socket.destroyed || !entry.socket.writable) {
      return false;
    }
    entry.socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8")));
    return true;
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
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        settlePending(id, fallbackPayload("bridge_timeout"));
      }, timeoutMs);

      entry.pendingIds.add(id);
      pendingRpcs.set(id, { resolve, timer, entry });

      const message = payload !== undefined ? { id, type, payload } : { id, type };
      const sent = sendWsJson(entry, message);
      if (!sent) {
        settlePending(id, fallbackPayload("extension_disconnected"));
      }
    });
  }

  async function getStatus() {
    const extensions = [];
    for (const entry of sockets) {
      if (!entry.closed && !entry.socket.destroyed) {
        extensions.push({
          id: entry.id,
          extensionId: entry.extensionId,
          browser: detectBrowserName(entry.userAgent),
          userAgent: entry.userAgent,
          version: entry.version,
          connectedAt: entry.connectedAt,
          lastSeenAt: entry.lastSeenAt,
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

  async function listTabs() {
    const healthy = getHealthyEntries();
    if (healthy.length === 0) {
      return { ok: false, reason: "no_extension_connected", tabs: [] };
    }
    const perEntry = await Promise.all(
      healthy.map(async (entry) => {
        const res = await dispatchRpcToEntry(
          entry,
          "list_tabs",
          undefined,
          Math.min(defaultTimeoutMs, 4000),
          (reason) => ({ ok: false, reason, tabs: [] }),
        );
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
    const timeoutMs =
      Number.isInteger(req?.timeoutMs) && req.timeoutMs > 0
        ? req.timeoutMs
        : defaultTimeoutMs;
    const mkFallback = (reason) => ({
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
      if (candidates.length === 0) {
        return mkFallback("no_extension_connected");
      }
    }
    if (typeof req?.extensionId === "string" && req.extensionId.trim()) {
      const wantedExt = req.extensionId.trim();
      candidates = candidates.filter((e) => e.extensionId === wantedExt);
      if (candidates.length === 0) {
        return mkFallback("no_extension_connected");
      }
    }
    if (candidates.length === 0) {
      return mkFallback("no_extension_connected");
    }

    let lastRes = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const entry = candidates[i];
      const res = await dispatchRpcToEntry(entry, "exec_pipeline", req, timeoutMs, mkFallback);
      lastRes = res;
      if (res?.ok) return res;
      const reasonStr = String(res?.reason || "");
      const tabNotInBrowser =
        Number.isInteger(req?.tabId) &&
        /no tab with id|tab_resolution_failed|tab_not_found/i.test(reasonStr);
      if (!tabNotInBrowser) return res;
    }
    return lastRes || mkFallback("no_extension_connected");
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
    if (req.headers.origin !== undefined) {
      sendJson(res, 403, { ok: false, error: "origin_forbidden" });
      return;
    }

    const authHeader = req.headers.authorization;
    const match = typeof authHeader === "string" ? /^Bearer\s+(.+)$/i.exec(authHeader) : null;
    const token = match ? match[1].trim() : "";
    if (!safeEqualSecret(token, secret)) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }

    const url = new URL(req.url || "/", `http://${BRIDGE_HOST}`);

    if (req.method === "GET" && url.pathname === "/api/status") {
      sendJson(res, 200, await getStatus());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/tabs") {
      sendJson(res, 200, await listTabs());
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
    const url = new URL(req.url || "/", `http://${BRIDGE_HOST}`);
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
    if (upgradeHeader !== "websocket" || typeof wsKey !== "string" || !wsKey.trim()) {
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
      lastSeenAt: new Date().toISOString(),
      closed: false,
      pendingIds: new Set(),
    };
    sockets.add(entry);

    let rxBuffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragOpcode = null;
    let fragChunks = [];

    function cleanupSocket(reason = "extension_disconnected") {
      if (entry.closed) return;
      entry.closed = true;
      sockets.delete(entry);
      for (const rpcId of Array.from(entry.pendingIds)) {
        const pending = pendingRpcs.get(rpcId);
        if (pending) {
          settlePending(rpcId, {
            ok: false,
            fallbackToUia: true,
            reason,
            completedSteps: 0,
            steps: [],
            reads: {},
            tabs: [],
          });
        }
      }
    }

    function handleTextMessage(text) {
      entry.lastSeenAt = new Date().toISOString();
      let msg;
      try {
        msg = JSON.parse(text);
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
        sendWsJson(entry, { type: "pong", ...(msg.id ? { id: msg.id } : {}), ts: Date.now() });
        return;
      }

      if (msg.type === "result" && typeof msg.id === "string") {
        settlePending(msg.id, msg.payload !== undefined ? msg.payload : msg);
      }
    }

    function consumeFrames() {
      while (rxBuffer.length >= 2) {
        const b0 = rxBuffer[0];
        const b1 = rxBuffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        const len7 = b1 & 0x7f;

        let offset = 2;
        let payloadLen = len7;

        if (len7 === 126) {
          if (rxBuffer.length < 4) break;
          payloadLen = rxBuffer.readUInt16BE(2);
          offset = 4;
        } else if (len7 === 127) {
          if (rxBuffer.length < 10) break;
          const bigLen = rxBuffer.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
            socket.write(encodeCloseFrame(1009, "Frame too large"));
            socket.end();
            cleanupSocket("frame_too_large");
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > MAX_WS_FRAME_BYTES) {
          socket.write(encodeCloseFrame(1009, "Frame too large"));
          socket.end();
          cleanupSocket("frame_too_large");
          return;
        }

        const headerLen = offset + (masked ? 4 : 0);
        const totalLen = headerLen + payloadLen;
        if (rxBuffer.length < totalLen) break;

        let payload = rxBuffer.subarray(headerLen, totalLen);
        if (masked) {
          const maskKey = rxBuffer.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ maskKey[i & 3];
          }
          payload = unmasked;
        } else {
          payload = Buffer.from(payload);
        }

        rxBuffer = rxBuffer.subarray(totalLen);

        if (opcode === 0x8) {
          const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeCloseFrame(closeCode));
            socket.end();
          }
          cleanupSocket();
          return;
        }

        if (opcode === 0x9) {
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeWsFrame(0xA, payload));
          }
          continue;
        }

        if (opcode === 0xA) {
          entry.lastSeenAt = new Date().toISOString();
          continue;
        }

        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            if (opcode === 0x1) {
              handleTextMessage(payload.toString("utf8"));
            }
          } else {
            fragOpcode = opcode;
            fragChunks = [payload];
          }
          continue;
        }

        if (opcode === 0x0 && fragOpcode !== null) {
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            const completeOpcode = fragOpcode;
            fragOpcode = null;
            fragChunks = [];
            if (completeOpcode === 0x1) {
              handleTextMessage(full.toString("utf8"));
            }
          }
        }
      }
    }

    if (rxBuffer.length > 0) {
      consumeFrames();
    }

    socket.on("data", (chunk) => {
      rxBuffer = rxBuffer.length > 0 ? Buffer.concat([rxBuffer, chunk]) : chunk;
      consumeFrames();
    });

    socket.on("close", () => cleanupSocket());
    socket.on("error", () => cleanupSocket());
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

    if (extensionDir) {
      syncExtensionBridgeConfig(extensionDir, {
        host: BRIDGE_HOST,
        port: actualPort,
        secret,
      });
    }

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
        for (const entry of Array.from(sockets)) {
          entry.closed = true;
          for (const rpcId of Array.from(entry.pendingIds)) {
            settlePending(rpcId, {
              ok: false,
              fallbackToUia: true,
              reason: "hub_closed",
              completedSteps: 0,
              steps: [],
              reads: {},
              tabs: [],
            });
          }
          try {
            if (!entry.socket.destroyed && entry.socket.writable) {
              entry.socket.write(encodeCloseFrame(1001, "Hub closing"));
            }
            entry.socket.destroy();
          } catch {}
        }
        sockets.clear();
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(() => resolve()));
      },
    };
  }

  let promotedLeader = null;
  let promotionInFlight = null;

  const peerHandle = {
    mode: "peer",
    port: targetPort,
    secret,
    async getStatus() {
      if (promotedLeader) return promotedLeader.getStatus();
      return callWithAutoPromote(
        () =>
          peerHttpRequest({
            port: targetPort,
            secret,
            method: "GET",
            apiPath: "/api/status",
            timeoutMs: 5000,
          }),
        (leader) => leader.getStatus(),
      );
    },
    async listTabs() {
      if (promotedLeader) return promotedLeader.listTabs();
      return callWithAutoPromote(
        () =>
          peerHttpRequest({
            port: targetPort,
            secret,
            method: "GET",
            apiPath: "/api/tabs",
            timeoutMs: defaultTimeoutMs + 2000,
          }),
        (leader) => leader.listTabs(),
      );
    },
    async execPipeline(req = {}) {
      if (promotedLeader) return promotedLeader.execPipeline(req);
      const reqTimeout =
        Number.isInteger(req?.timeoutMs) && req.timeoutMs > 0
          ? req.timeoutMs
          : defaultTimeoutMs;
      return callWithAutoPromote(
        () =>
          peerHttpRequest({
            port: targetPort,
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
            port: targetPort,
            secret,
            method: "POST",
            apiPath: "/api/reload",
            timeoutMs: 6000,
          }),
        (leader) => leader.reloadExtensions(),
      );
    },
    async close() {
      if (promotedLeader) {
        await promotedLeader.close();
      }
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

  async function callWithAutoPromote(peerFn, leaderFn) {
    try {
      return await peerFn();
    } catch (err) {
      if (!isConnRefusedError(err) || remainingPromotions <= 0) {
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
