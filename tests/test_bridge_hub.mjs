import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBridgeHub } from "../src/bg-bridge-hub.mjs";
import { loadOrCreateBridgeSecret } from "../src/contracts.mjs";
import { executePipeline, handleBridgeMessage } from "../extension/background.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function httpProbe({ port, method = "GET", apiPath = "/api/status", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const reqHeaders = { Connection: "close", ...headers };
    if (payload !== null) {
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { host: "127.0.0.1", port, path: apiPath, method, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ statusCode: res.statusCode, text, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function encodeClientFrame(opcode, payloadBuf, maskKey = crypto.randomBytes(4)) {
  const len = payloadBuf.length;
  const b0 = 0x80 | (opcode & 0x0f);
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = b0;
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = b0;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = b0;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, masked]);
}

function connectRawWs({ port, pathWithQuery, headers = {} }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString("base64");
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      const lines = [
        `GET ${pathWithQuery} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`${k}: ${v}`);
      }
      lines.push("", "");
      socket.write(lines.join("\r\n"));
    });

    let handshakeBuf = Buffer.alloc(0);
    let handshakeDone = false;
    let frameBuf = Buffer.alloc(0);
    const listeners = [];

    function parseServerFrames() {
      while (frameBuf.length >= 2) {
        const b0 = frameBuf[0];
        const b1 = frameBuf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        const len7 = b1 & 0x7f;
        assert.equal(masked, false, "Server WS frames MUST be unmasked");

        let offset = 2;
        let payloadLen = len7;
        if (len7 === 126) {
          if (frameBuf.length < 4) break;
          payloadLen = frameBuf.readUInt16BE(2);
          offset = 4;
        } else if (len7 === 127) {
          if (frameBuf.length < 10) break;
          payloadLen = Number(frameBuf.readBigUInt64BE(2));
          offset = 10;
        }

        const totalLen = offset + payloadLen;
        if (frameBuf.length < totalLen) break;

        const payload = Buffer.from(frameBuf.subarray(offset, totalLen));
        frameBuf = frameBuf.subarray(totalLen);

        for (const cb of listeners) {
          cb({ opcode, len7, payload });
        }
      }
    }

    socket.on("data", (chunk) => {
      if (!handshakeDone) {
        handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
        const sepIdx = handshakeBuf.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;

        handshakeDone = true;
        const headerText = handshakeBuf.subarray(0, sepIdx).toString("utf8");
        const statusLine = headerText.split("\r\n")[0];
        const statusCode = Number(statusLine.split(" ")[1]);
        const remainder = handshakeBuf.subarray(sepIdx + 4);

        if (statusCode !== 101) {
          socket.destroy();
          resolve({ upgraded: false, statusCode, headerText });
          return;
        }

        const expectedAccept = crypto
          .createHash("sha1")
          .update(wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
          .digest("base64");
        assert.ok(
          headerText.toLowerCase().includes(`sec-websocket-accept: ${expectedAccept.toLowerCase()}`),
          "Missing or invalid Sec-WebSocket-Accept header",
        );

        const client = {
          upgraded: true,
          statusCode,
          socket,
          onFrame(cb) {
            listeners.push(cb);
          },
          sendText(text, { splitChunks = 1 } = {}) {
            const frame = encodeClientFrame(0x1, Buffer.from(text, "utf8"));
            if (splitChunks <= 1) {
              socket.write(frame);
              return;
            }
            const chunkSize = Math.max(1, Math.ceil(frame.length / splitChunks));
            for (let i = 0; i < frame.length; i += chunkSize) {
              socket.write(frame.subarray(i, i + chunkSize));
            }
          },
          sendRaw(buf) {
            socket.write(buf);
          },
          sendPing(buf) {
            socket.write(encodeClientFrame(0x9, buf));
          },
          close() {
            if (!socket.destroyed) {
              socket.write(encodeClientFrame(0x8, Buffer.from([0x03, 0xe8])));
              socket.end();
              socket.destroy();
            }
          },
        };

        resolve(client);
        if (remainder.length > 0) {
          frameBuf = remainder;
          parseServerFrames();
        }
        return;
      }

      frameBuf = Buffer.concat([frameBuf, chunk]);
      parseServerFrames();
    });

    socket.on("error", (err) => {
      if (!handshakeDone) reject(err);
    });
  });
}

async function runTests() {
  const prevStateDirEnv = process.env.CUA_FAST_STATE_DIR;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cua-fast-bridge-test-"));
  const tmpStateDir = path.join(tmpRoot, "state");
  const tmpExtDir = path.join(tmpRoot, "extension");
  fs.mkdirSync(tmpStateDir, { recursive: true });
  fs.mkdirSync(tmpExtDir, { recursive: true });
  process.env.CUA_FAST_STATE_DIR = tmpStateDir;

  try {
    // 1. Test setup-extension.mjs CLI with isolated temp dir & masked/unmasked secret
    const setupOutMasked = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts", "setup-extension.mjs"), "--extension-dir", tmpExtDir],
      { encoding: "utf8", env: { ...process.env, CUA_FAST_STATE_DIR: tmpStateDir } },
    );
    const setupParsedMasked = JSON.parse(setupOutMasked);
    assert.equal(setupParsedMasked.ok, true);
    assert.ok(setupParsedMasked.secret.includes("..."), "Secret must be masked by default");
    assert.ok(fs.existsSync(setupParsedMasked.configPath));

    const setupOutUnmasked = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "scripts", "setup-extension.mjs"),
        "--extension-dir",
        tmpExtDir,
        "--show-secret",
      ],
      { encoding: "utf8", env: { ...process.env, CUA_FAST_STATE_DIR: tmpStateDir } },
    );
    const setupParsedUnmasked = JSON.parse(setupOutUnmasked);
    assert.match(setupParsedUnmasked.secret, /^[0-9a-f]{64}$/);
    const { secret } = loadOrCreateBridgeSecret(tmpStateDir);
    assert.equal(setupParsedUnmasked.secret, secret);

    // 2. Start leader on ephemeral port 0
    const hub = await ensureBridgeHub({
      port: 0,
      stateDir: tmpStateDir,
      extensionDir: tmpExtDir,
      allowTestClient: true,
      requestTimeoutMs: 5000,
    });

    try {
      assert.equal(hub.mode, "leader");
      assert.ok(hub.port > 0);
      const syncedCfg = JSON.parse(
        fs.readFileSync(path.join(tmpExtDir, "bridge-config.json"), "utf8"),
      );
      assert.equal(syncedCfg.port, hub.port);
      assert.equal(syncedCfg.token, hub.secret);

      // 3. HTTP Origin & Bearer Auth Security Checks
      const httpEvilOrigin = await httpProbe({
        port: hub.port,
        apiPath: "/api/status",
        headers: { Origin: "http://evil.example", Authorization: `Bearer ${hub.secret}` },
      });
      assert.equal(httpEvilOrigin.statusCode, 403);

      const httpEvilOriginNoAuth = await httpProbe({
        port: hub.port,
        apiPath: "/api/status",
        headers: { Origin: "http://evil.example" },
      });
      assert.equal(httpEvilOriginNoAuth.statusCode, 403);

      const httpNoAuth = await httpProbe({ port: hub.port, apiPath: "/api/status" });
      assert.equal(httpNoAuth.statusCode, 401);

      const httpBadAuth = await httpProbe({
        port: hub.port,
        apiPath: "/api/status",
        headers: { Authorization: "Bearer deadbeef" },
      });
      assert.equal(httpBadAuth.statusCode, 401);

      const httpGoodStatus = await httpProbe({
        port: hub.port,
        apiPath: "/api/status",
        headers: { Authorization: `Bearer ${hub.secret}` },
      });
      assert.equal(httpGoodStatus.statusCode, 200);
      assert.equal(httpGoodStatus.json.ok, true);
      assert.equal(httpGoodStatus.json.connectedExtensions, 0);

      // 4. WebSocket Origin & Token Security Checks
      const wsEvilOrigin = await connectRawWs({
        port: hub.port,
        pathWithQuery: `/ws?token=${hub.secret}`,
        headers: { Origin: "http://evil.example" },
      });
      assert.equal(wsEvilOrigin.upgraded, false);
      assert.equal(wsEvilOrigin.statusCode, 403);

      const wsHttpsOrigin = await connectRawWs({
        port: hub.port,
        pathWithQuery: `/ws?token=${hub.secret}`,
        headers: { Origin: "https://evil.example" },
      });
      assert.equal(wsHttpsOrigin.upgraded, false);
      assert.equal(wsHttpsOrigin.statusCode, 403);

      const wsBadToken = await connectRawWs({
        port: hub.port,
        pathWithQuery: "/ws?token=wrongtoken",
        headers: { Origin: "chrome-extension://mockext000000000000000000000001" },
      });
      assert.equal(wsBadToken.upgraded, false);
      assert.equal(wsBadToken.statusCode, 401);

      const wsMissingToken = await connectRawWs({
        port: hub.port,
        pathWithQuery: "/ws",
        headers: { Origin: "chrome-extension://mockext000000000000000000000001" },
      });
      assert.equal(wsMissingToken.upgraded, false);
      assert.equal(wsMissingToken.statusCode, 401);

      // No extension connected -> clean UIA fallback
      const noExtExec = await hub.execPipeline({ steps: [{ action: "click", query: "Save" }] });
      assert.equal(noExtExec.ok, false);
      assert.equal(noExtExec.fallbackToUia, true);
      assert.equal(noExtExec.reason, "no_extension_connected");

      // 5. Connect internal test client & test RFC-6455 <126 (42B), 126 (2500B), 127 (70000B)
      //    plus split TCP packets, coalesced frames, and ping->pong
      const testClient = await connectRawWs({
        port: hub.port,
        pathWithQuery: `/ws?token=${hub.secret}`,
        headers: { "x-cua-internal-test": "1" },
      });
      assert.equal(testClient.upgraded, true);

      const serverLen7s = [];
      let pongFrameReceived = null;

      testClient.onFrame(({ opcode, len7, payload }) => {
        if (opcode === 0xA) {
          pongFrameReceived = payload.toString("utf8");
          return;
        }
        if (opcode !== 0x1) return;
        serverLen7s.push({ len7, len: payload.length });
        const msg = JSON.parse(payload.toString("utf8"));
        if (msg.type === "exec_pipeline") {
          const echoStr = msg.payload?.steps?.[0]?.text || "";
          const reply = JSON.stringify({
            id: msg.id,
            type: "result",
            payload: {
              ok: true,
              completedSteps: 1,
              steps: [{ idx: 0, action: "type", ms: 2, ok: true }],
              reads: { echoed: echoStr },
            },
          });
          testClient.sendText(reply, { splitChunks: echoStr.length > 60000 ? 7 : 1 });
        }
      });

      // Test raw control ping -> pong
      testClient.sendPing(Buffer.from("ping-check", "utf8"));

      // Test coalesced frames in one TCP write + 3 payload tiers: 42B, 2500B, 70000B
      const f1 = encodeClientFrame(
        0x1,
        Buffer.from(JSON.stringify({ type: "hello", extensionId: "test-rfc6455" }), "utf8"),
      );
      const f2 = encodeClientFrame(0x1, Buffer.from(JSON.stringify({ type: "ping" }), "utf8"));
      testClient.sendRaw(Buffer.concat([f1, f2]));

      for (const size of [42, 2500, 70000]) {
        const text = "W".repeat(size);
        const res = await hub.execPipeline({
          steps: [{ action: "type", query: "box", text }],
        });
        assert.equal(res.ok, true);
        assert.equal(res.reads.echoed.length, size);
        assert.equal(res.reads.echoed, text);
      }

      assert.equal(pongFrameReceived, "ping-check");
      assert.ok(serverLen7s.some((x) => x.len7 === 126), "Must exercise RFC-6455 126 length encoding");
      assert.ok(serverLen7s.some((x) => x.len7 === 127), "Must exercise RFC-6455 127 length encoding");
      testClient.close();

      // 6. Mock Chrome Extension: 5-step exec_pipeline & <input type="file"> boundary handoff
      const mockExt = await connectRawWs({
        port: hub.port,
        pathWithQuery: `/ws?token=${hub.secret}`,
        headers: { Origin: "chrome-extension://mockext000000000000000000000001" },
      });
      assert.equal(mockExt.upgraded, true);

      mockExt.sendText(
        JSON.stringify({
          type: "hello",
          extensionId: "mockext000000000000000000000001",
          userAgent: "Edge-Win11-Mock",
          version: "1.0.0",
        }),
      );

      mockExt.onFrame(({ opcode, payload }) => {
        if (opcode !== 0x1) return;
        const msg = JSON.parse(payload.toString("utf8"));
        if (msg.type === "list_tabs") {
          mockExt.sendText(
            JSON.stringify({
              id: msg.id,
              type: "result",
              payload: {
                ok: true,
                tabs: [{ id: 101, title: "Workspace Portal", url: "https://example.local/app" }],
              },
            }),
          );
        } else if (msg.type === "exec_pipeline") {
          const steps = msg.payload?.steps || [];
          const hasFileStep = steps.some(
            (s) => s.action === "click" && s.query === "Upload Attachment",
          );
          if (hasFileStep) {
            mockExt.sendText(
              JSON.stringify({
                id: msg.id,
                type: "result",
                payload: {
                  ok: false,
                  fallbackToUia: true,
                  reason: "file_dialog_requires_uia",
                  completedSteps: 1,
                  steps: [
                    { idx: 0, action: "open_url", ms: 5, ok: true },
                    { idx: 1, action: "click", ms: 2, ok: false, reason: "file_dialog_requires_uia" },
                  ],
                  reads: {},
                },
              }),
            );
            return;
          }
          mockExt.sendText(
            JSON.stringify({
              id: msg.id,
              type: "result",
              payload: {
                ok: true,
                tabId: 101,
                completedSteps: steps.length,
                steps: steps.map((s, idx) => ({ idx, action: s.action, ms: 3, ok: true })),
                reads: { resultBox: "5-step-pipeline-complete" },
              },
            }),
          );
        } else if (msg.type === "reload_extension") {
          mockExt.sendText(
            JSON.stringify({
              id: msg.id,
              type: "result",
              payload: { ok: true, reloading: true },
            }),
          );
        }
      });

      // Wait briefly for hello metadata to register
      await new Promise((r) => setTimeout(r, 30));
      const statusWithExt = await hub.getStatus();
      assert.equal(statusWithExt.connectedExtensions, 1);
      assert.equal(statusWithExt.extensions[0].extensionId, "mockext000000000000000000000001");

      const fiveStepRes = await hub.execPipeline({
        steps: [
          { action: "open_url", url: "https://example.local/app" },
          { action: "click", query: "New Item" },
          { action: "type", query: "Title", text: "Win11 Bridge Task" },
          { action: "wait_text", pattern: "Saved" },
          { action: "read_text", key: "resultBox", maxChars: 500 },
        ],
      });
      assert.equal(fiveStepRes.ok, true);
      assert.equal(fiveStepRes.completedSteps, 5);
      assert.equal(fiveStepRes.reads.resultBox, "5-step-pipeline-complete");

      const fileHandoffRes = await hub.execPipeline({
        steps: [
          { action: "open_url", url: "https://example.local/upload" },
          { action: "click", query: "Upload Attachment" },
        ],
      });
      assert.equal(fileHandoffRes.ok, false);
      assert.equal(fileHandoffRes.fallbackToUia, true);
      assert.equal(fileHandoffRes.reason, "file_dialog_requires_uia");

      const reloadHttp = await httpProbe({
        port: hub.port,
        method: "POST",
        apiPath: "/api/reload",
        headers: { Authorization: `Bearer ${hub.secret}` },
      });
      assert.equal(reloadHttp.statusCode, 200);
      assert.equal(reloadHttp.json.ok, true);
      assert.equal(reloadHttp.json.reloading, true);

      // 7. Peer mode (EADDRINUSE) & auto-promotion after leader closes
      const peer = await ensureBridgeHub({
        port: hub.port,
        stateDir: tmpStateDir,
        extensionDir: tmpExtDir,
      });
      assert.equal(peer.mode, "peer");
      assert.equal(peer.port, hub.port);

      const peerStatus = await peer.getStatus();
      assert.equal(peerStatus.ok, true);
      assert.equal(peerStatus.mode, "leader");
      assert.equal(peerStatus.connectedExtensions, 1);

      const peerTabs = await peer.listTabs();
      assert.equal(peerTabs.ok, true);
      assert.equal(peerTabs.tabs[0].id, 101);

      const peerExec = await peer.execPipeline({
        steps: [
          { action: "open_url", url: "https://example.local/app" },
          { action: "click", query: "New Item" },
          { action: "type", query: "Title", text: "Peer Exec" },
          { action: "wait_text", pattern: "Saved" },
          { action: "read_text", key: "resultBox" },
        ],
      });
      assert.equal(peerExec.ok, true);
      assert.equal(peerExec.reads.resultBox, "5-step-pipeline-complete");

      // Close leader -> peer must auto-promote to leader seamlessly on next call
      mockExt.close();
      await hub.close();

      const promotedStatus = await peer.getStatus();
      assert.equal(peer.mode, "leader");
      assert.equal(promotedStatus.ok, true);
      assert.equal(promotedStatus.mode, "leader");
      assert.equal(promotedStatus.port, peer.port);
      assert.equal(promotedStatus.connectedExtensions, 0);

      // Reconnect mock extension to newly promoted leader
      const reconnectedExt = await connectRawWs({
        port: peer.port,
        pathWithQuery: `/ws?token=${peer.secret}`,
        headers: { Origin: "chrome-extension://mockext000000000000000000000001" },
      });
      assert.equal(reconnectedExt.upgraded, true);
      reconnectedExt.onFrame(({ opcode, payload }) => {
        if (opcode !== 0x1) return;
        const msg = JSON.parse(payload.toString("utf8"));
        if (msg.type === "exec_pipeline") {
          reconnectedExt.sendText(
            JSON.stringify({
              id: msg.id,
              type: "result",
              payload: { ok: true, completedSteps: 1, steps: [], reads: { promoted: "yes" } },
            }),
          );
        }
      });

      const postPromoteExec = await peer.execPipeline({
        steps: [{ action: "read_text", key: "promoted" }],
      });
      assert.equal(postPromoteExec.ok, true);
      assert.equal(postPromoteExec.reads.promoted, "yes");

      reconnectedExt.close();
      await peer.close();
    } finally {
      await hub.close().catch(() => {});
    }

    // 8. Exercise extension/background.js real pipeline logic (Zero-Focus, restricted scheme,
    //    exact-beats-substring click matching, split icon+text wrapper, <input type="file"> UIA handoff)
    await testBackgroundPipelineDirect();

    console.log("ALL_BRIDGE_HUB_TESTS_PASSED");
  } finally {
    if (prevStateDirEnv === undefined) {
      delete process.env.CUA_FAST_STATE_DIR;
    } else {
      process.env.CUA_FAST_STATE_DIR = prevStateDirEnv;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testBackgroundPipelineDirect() {
  const tabUpdateCalls = [];
  const tabCreateCalls = [];
  const tabRemoveCalls = [];
  const windowUpdateCalls = [];
  const clickedTargets = [];

  function makeEl({
    tagName,
    id = "",
    text = "",
    ariaLabel = "",
    href = "",
    type = "",
    role = "",
    placeholder = "",
    name = "",
    value = "",
    classes = [],
    onclick = null,
    htmlFor = "",
    control = null,
    children = [],
  }) {
    const dispatchedEvents = [];
    const el = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      id,
      innerText: text,
      textContent: text,
      type,
      name,
      value,
      href,
      htmlFor,
      control,
      children,
      parentElement: null,
      labels: [],
      focused: false,
      dispatchedEvents,
      attributes: {
        "aria-label": ariaLabel,
        placeholder,
        name,
        role,
        href,
        onclick: onclick || "",
      },
      getAttribute(k) {
        return this.attributes[k] || null;
      },
      getBoundingClientRect() {
        return { left: 10, top: 10, width: 100, height: 32 };
      },
      focus() {
        this.focused = true;
        if (globalThis.document) {
          globalThis.document.activeElement = this;
        }
      },
      matches(selector) {
        const parts = selector.split(",").map((s) => s.trim());
        return parts.some((p) => {
          if (p === "a") return this.tagName === "A";
          if (p === "a[href]") return this.tagName === "A" && Boolean(this.attributes.href);
          if (p === "button") return this.tagName === "BUTTON";
          if (p === "label") return this.tagName === "LABEL";
          if (p === "textarea") return this.tagName === "TEXTAREA";
          if (p === '[contenteditable="true"]') return this.attributes.contenteditable === "true";
          if (p === 'input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"])') {
            return (
              this.tagName === "INPUT" &&
              !["hidden", "file", "button", "submit"].includes(this.type)
            );
          }
          if (p === 'input[type="file"]') return this.tagName === "INPUT" && this.type === "file";
          if (p === 'input[type="checkbox"]') return this.tagName === "INPUT" && this.type === "checkbox";
          if (p === 'input[type="radio"]') return this.tagName === "INPUT" && this.type === "radio";
          if (p === 'input[type="button"]') return this.tagName === "INPUT" && this.type === "button";
          if (p === 'input[type="submit"]') return this.tagName === "INPUT" && this.type === "submit";
          if (p === '[role="button"]') return this.attributes.role === "button";
          if (p === '[role="tab"]') return this.attributes.role === "tab";
          if (p === '[role="listitem"]') return this.attributes.role === "listitem";
          if (p === '[role="menuitem"]') return this.attributes.role === "menuitem";
          if (p === '[role="combobox"]') return this.attributes.role === "combobox";
          if (p === '[role="option"]') return this.attributes.role === "option";
          if (p === '[role="listbox"]') return this.attributes.role === "listbox";
          if (p === '[role="radio"]') return this.attributes.role === "radio";
          if (p === '[role="checkbox"]') return this.attributes.role === "checkbox";
          if (p === '[role="link"]') return this.attributes.role === "link";
          if (p === '[aria-haspopup="listbox"]') return this.attributes["aria-haspopup"] === "listbox";
          if (p === '[data-identifier]') return Boolean(this.attributes["data-identifier"]);
          if (p === '[tabindex="0"]') return this.attributes.tabindex === "0";
          if (p === "select") return this.tagName === "SELECT";
          if (p === "option") return this.tagName === "OPTION";
          if (p === "[onclick]") return Boolean(this.attributes.onclick);
          if (p === "[aria-selected]") return Boolean(this.attributes["aria-selected"]);
          if (p.startsWith(".")) return classes.includes(p.slice(1));
          return false;
        });
      },
      closest(selector) {
        let cur = this;
        while (cur) {
          if (cur.matches(selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      contains(other) {
        if (other === this) return true;
        return this.children.some((c) => c.contains(other));
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const visit = (node) => {
          for (const c of node.children) {
            if (c.matches(sel)) out.push(c);
            visit(c);
          }
        };
        visit(this);
        return out;
      },
      dispatchEvent(ev) {
        dispatchedEvents.push(ev?.type || "event");
      },
      click() {
        clickedTargets.push(this.id || this.innerText || this.href);
      },
    };
    for (const c of children) c.parentElement = el;
    return el;
  }

  const proseLink = makeEl({
    tagName: "a",
    id: "hero-prose-link",
    text: "Click Submit button below to finalize your report",
    href: "/help",
  });
  const exactBtn = makeEl({
    tagName: "button",
    id: "exact-submit-btn",
    text: "Submit",
  });
  const iconLink = makeEl({
    tagName: "a",
    id: "nav-courses-icon",
    text: "",
    href: "/courses",
  });
  const labelSpan = makeEl({
    tagName: "span",
    id: "nav-courses-label",
    text: "Courses",
  });
  const navWrapper = makeEl({
    tagName: "div",
    id: "nav-courses-wrapper",
    role: "listitem",
    classes: ["nav-entry"],
    text: "Courses",
    children: [iconLink, labelSpan],
  });
  const settingsIconLink = makeEl({
    tagName: "a",
    id: "nav-settings-icon",
    ariaLabel: "Settings",
    text: "",
    href: "/settings",
  });
  const settingsTextLink = makeEl({
    tagName: "a",
    id: "nav-settings-text",
    text: "Settings",
    href: "/settings",
  });
  const settingsWrapper = makeEl({
    tagName: "div",
    id: "nav-settings-wrapper",
    role: "listitem",
    classes: ["nav-entry"],
    text: "Settings",
    children: [settingsIconLink, settingsTextLink],
  });
  const searchInput = makeEl({
    tagName: "input",
    id: "search-box",
    type: "text",
    placeholder: "Search modules",
  });
  const inPageTab = makeEl({
    tagName: "button",
    id: "overview-tab-btn",
    role: "tab",
    text: "Overview",
  });
  const fileInput = makeEl({
    tagName: "input",
    id: "hidden-file-input",
    type: "file",
  });
  const uploadLabel = makeEl({
    tagName: "label",
    id: "upload-label",
    text: "Choose File",
    htmlFor: "hidden-file-input",
    control: fileInput,
  });
  const dupLinkExport = makeEl({
    tagName: "a",
    id: "dup-export-link",
    text: "Export",
    href: "/export",
  });
  const dupBtnExport = makeEl({
    tagName: "button",
    id: "dup-export-btn",
    text: "Export",
  });
  dupBtnExport.role = "button";
  searchInput.form = {
    submitted: 0,
    requestSubmit() {
      this.submitted += 1;
    },
  };

  const allElements = [
    proseLink,
    exactBtn,
    navWrapper,
    iconLink,
    labelSpan,
    settingsWrapper,
    settingsIconLink,
    settingsTextLink,
    searchInput,
    inPageTab,
    fileInput,
    uploadLabel,
    dupLinkExport,
    dupBtnExport,
  ];

  globalThis.window = {
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  globalThis.document = {
    readyState: "complete",
    activeElement: null,
    body: {
      innerText: "Portal Ready\nSubmit\nCourses",
      dispatchEvent() {
        return true;
      },
    },
    getElementById: (id) => allElements.find((e) => e.id === id) || null,
    querySelectorAll: (sel) => {
      const parts = sel.split(",").map((s) => s.trim());
      return allElements.filter((el) =>
        parts.some((p) => {
          if (p === "span") return el.tagName === "SPAN";
          if (p === "div") return el.tagName === "DIV";
          return el.matches(p);
        }),
      );
    },
  };

  globalThis.chrome = {
    tabs: {
      async query() {
        return [{ id: 77, windowId: 1, url: "https://example.local/home", title: "Home", status: "complete" }];
      },
      async get(id) {
        if (id === 999999) {
          throw new Error(`No tab with id: ${id}`);
        }
        return { id, windowId: 1, url: "https://example.local/home", title: "Home", status: "complete" };
      },
      async update(id, props) {
        tabUpdateCalls.push({ id, props });
        return { id, windowId: 1, ...props };
      },
      async create(props) {
        tabCreateCalls.push(props);
        return { id: 88, windowId: 1, ...props };
      },
      async remove(id) {
        tabRemoveCalls.push(id);
      },
    },
    windows: {
      async update(id, props) {
        windowUpdateCalls.push({ id, props });
      },
    },
    scripting: {
      async executeScript({ func, args = [] }) {
        return [{ result: func(...args) }];
      },
    },
  };

  try {
    // Test restricted URL scheme fallback
    const restrictedRes = await executePipeline({
      steps: [{ action: "open_url", url: "chrome://settings" }],
    });
    assert.equal(restrictedRes.ok, false);
    assert.equal(restrictedRes.fallbackToUia, true);
    assert.equal(restrictedRes.reason, "restricted_url_scheme");

    // Test exact-beats-substring + split icon/text wrappers + type + switch_tab + wait_text + read_text + zero focus
    const okRes = await executePipeline({
      steps: [
        { action: "open_url", url: "https://example.local/dashboard" },
        { action: "click", query: "Submit" },
        { action: "click", query: "Courses" },
        { action: "click", query: "Settings" },
        { action: "type", query: "Search modules", text: "Loopback Hub" },
        { action: "switch_tab", query: "Overview" },
        { action: "wait_text", pattern: "Portal Ready", timeoutMs: 500 },
        { action: "sleep", ms: 5 },
        { action: "read_text", key: "body", maxChars: 100 },
      ],
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.completedSteps, 9);
    assert.equal(searchInput.focused, true);
    assert.equal(searchInput.value, "Loopback Hub");
    assert.deepEqual(searchInput.dispatchedEvents, ["input", "change"]);
    assert.deepEqual(clickedTargets, [
      "exact-submit-btn",
      "nav-courses-icon",
      "nav-settings-text",
      "overview-tab-btn",
    ]);
    assert.equal(windowUpdateCalls.length, 0, "Zero-Focus rule: windows.update must not be called");
    assert.ok(
      tabUpdateCalls.every((c) => c.props.active !== true),
      "Zero-Focus rule: active:true must never be passed to tabs.update",
    );

    // Test <label> pointing to <input type="file"> triggers clean UIA handoff
    const fileLabelRes = await executePipeline({
      steps: [{ action: "click", query: "Choose File" }],
    });
    assert.equal(fileLabelRes.ok, false);
    assert.equal(fileLabelRes.fallbackToUia, true);
    assert.equal(fileLabelRes.reason, "file_dialog_requires_uia");

    // Test explicit native_uia step
    const nativeUiaRes = await executePipeline({
      steps: [{ action: "native_uia" }],
    });
    assert.equal(nativeUiaRes.ok, false);
    assert.equal(nativeUiaRes.fallbackToUia, true);
    assert.equal(nativeUiaRes.reason, "explicit_native_uia_step");

    // Test ambiguous_click_target returns candidates diagnostics + rolePrefer disambiguates + newTab/pressEnter/press_key/close_tab
    const ambigRes = await executePipeline({
      steps: [{ action: "click", query: "Export" }],
    });
    assert.equal(ambigRes.ok, false);
    assert.match(ambigRes.reason, /ambiguous_click_target/);
    assert.ok(Array.isArray(ambigRes.candidates) && ambigRes.candidates.length >= 2);

    searchInput.dispatchedEvents.length = 0;
    const prevClicks = clickedTargets.length;
    const enhancedRes = await executePipeline({
      steps: [
        { action: "open_url", url: "https://example.local/new-bg", newTab: true },
        { action: "type", query: "Search modules", text: "Enter Query", pressEnter: true },
        { action: "click", query: "Export", rolePrefer: "Button" },
        { action: "press_key", key: "Enter" },
        { action: "close_tab" },
      ],
    });
    assert.equal(enhancedRes.ok, true, `enhancedRes failed: ${JSON.stringify(enhancedRes)}`);
    assert.equal(enhancedRes.completedSteps, 5);
    assert.equal(tabCreateCalls.at(-1)?.url, "https://example.local/new-bg");
    assert.equal(tabCreateCalls.at(-1)?.active, false);
    assert.ok(searchInput.dispatchedEvents.includes("keydown"));
    assert.ok(searchInput.dispatchedEvents.includes("keyup"));
    assert.ok(searchInput.form.submitted >= 1);
    assert.equal(clickedTargets[prevClicks], "dup-export-btn");
    assert.deepEqual(tabRemoveCalls, [88]);

    let runtimeReloadCount = 0;
    globalThis.chrome.runtime = {
      ...(globalThis.chrome.runtime || {}),
      reload: () => {
        runtimeReloadCount += 1;
      },
    };
    const wsReplies = [];
    await handleBridgeMessage({ id: "rel-1", type: "reload_extension" }, (reply) => wsReplies.push(reply));
    assert.deepEqual(wsReplies, [{ id: "rel-1", type: "result", payload: { ok: true, reloading: true } }]);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(runtimeReloadCount, 1);

    // 9. Regression check for BUG-15: sibling-label type, [role="combobox"] + [role="option"], and read_fields
    let comboVal = "Select option";
    const sibLabel = makeEl({ tagName: "div", id: "sib-name-label", text: "Display Name *" });
    const sibInput = makeEl({ tagName: "input", id: "sib-name-input", type: "text" });
    const sibFieldGroup = makeEl({ tagName: "div", id: "sib-field-group", children: [sibLabel, sibInput] });

    const comboLabel = makeEl({ tagName: "div", id: "combo-q-label", text: "Primary Track *" });
    const comboOpt = makeEl({ tagName: "div", id: "combo-opt-agents", role: "option", text: "AI Agents" });
    const comboBox = makeEl({ tagName: "div", id: "combo-trigger", role: "combobox", text: "Select option" });
    comboBox.click = () => {
      clickedTargets.push("combo-trigger");
      allElements.push(comboOpt);
    };
    comboOpt.click = () => {
      clickedTargets.push("combo-opt-agents");
      comboVal = "AI Agents";
      comboBox.innerText = comboVal;
      comboBox.textContent = comboVal;
    };
    const comboFieldGroup = makeEl({ tagName: "div", id: "combo-field-group", children: [comboLabel, comboBox] });
    allElements.push(sibFieldGroup, sibLabel, sibInput, comboFieldGroup, comboLabel, comboBox);

    const bug15Res = await executePipeline({
      steps: [
        { action: "type", query: "Display Name", text: "ZeroFocus Builder" },
        { action: "click", query: "Primary Track", rolePrefer: "Combobox" },
        { action: "click", query: "AI Agents", rolePrefer: "Option" },
        { action: "read_fields", key: "modalFields" },
      ],
    });
    assert.equal(bug15Res.ok, true, `BUG-15 regression failed: ${JSON.stringify(bug15Res)}`);
    assert.equal(sibInput.value, "ZeroFocus Builder");
    assert.equal(comboVal, "AI Agents");
    const rf = bug15Res.reads.modalFields || [];
    assert.ok(rf.some((f) => f.label.includes("Display Name") && f.value === "ZeroFocus Builder"));
    assert.ok(rf.some((f) => f.label.includes("Primary Track") && f.value === "AI Agents"));

    // 10. Regression check for BUG-17: [role="link"] + data-identifier OAuth row click + checkbox state
    const oauthRow = makeEl({ tagName: "div", id: "oauth-wjt", role: "link", text: "Test Builder" });
    oauthRow.attributes["data-identifier"] = "oauth-account-01";
    const consentCb = makeEl({ tagName: "input", id: "consent-cb", type: "checkbox", name: "consent", value: "on" });
    consentCb.checked = false;
    consentCb.disabled = false;
    consentCb.click = () => {
      clickedTargets.push("consent-cb");
      consentCb.checked = !consentCb.checked;
    };
    const consentLbl = makeEl({ tagName: "label", id: "consent-lbl", text: "Agree consent", children: [consentCb] });
    allElements.push(oauthRow, consentLbl, consentCb);

    const bug17Before = await executePipeline({
      steps: [
        { action: "click", query: "oauth-account-01" },
        { action: "read_fields", key: "before" },
        { action: "click", query: "consent-cb" },
        { action: "read_fields", key: "after" },
      ],
    });
    assert.equal(bug17Before.ok, true, `BUG-17 regression failed: ${JSON.stringify(bug17Before)}`);
    assert.ok(clickedTargets.includes("oauth-wjt"));
    assert.equal(bug17Before.reads.before.find((f) => f.id === "consent-cb")?.value, "unchecked");
    assert.equal(bug17Before.reads.after.find((f) => f.id === "consent-cb")?.value, "checked");
    assert.equal(bug17Before.reads.after.find((f) => f.id === "consent-cb")?.disabled, false);
    assert.equal(windowUpdateCalls.length, 0, "Zero-Focus rule violated during BUG-17 test");

    // 11. Regression check for BUG-18: explicit req.tabId missing from this profile must throw tab_not_found
    const bug18Res = await executePipeline({
      tabId: 999999,
      steps: [{ action: "read_text" }],
    });
    assert.equal(bug18Res.ok, false);
    assert.equal(bug18Res.reason, "tab_not_found:999999");
  } finally {
    delete globalThis.chrome;
    delete globalThis.document;
    delete globalThis.window;
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
