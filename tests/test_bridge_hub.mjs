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

      let mockExtListTabsCount = 0;
      mockExt.onFrame(({ opcode, payload }) => {
        if (opcode !== 0x1) return;
        const msg = JSON.parse(payload.toString("utf8"));
        if (msg.type === "list_tabs") {
          mockExtListTabsCount += 1;
          mockExt.sendText(
            JSON.stringify({
              id: msg.id,
              type: "result",
              payload: {
                ok: true,
                tabs: [
                  { id: 101, title: "Workspace Portal", url: "https://example.local/app" },
                  { id: 202, title: "X Tutorial", url: "https://x.com/ox_tobiiii/status/2130503429357486288" },
                ],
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

      // 6b. BUG-22 multi-Chrome-profile urlPattern pre-routing across concurrent profiles
      const mockExtZoom = await connectRawWs({
        port: hub.port,
        pathWithQuery: `/ws?token=${hub.secret}`,
        headers: { Origin: "chrome-extension://mockextzoom00000000000000000002" },
      });
      assert.equal(mockExtZoom.upgraded, true);
      mockExtZoom.sendText(
        JSON.stringify({
          type: "hello",
          extensionId: "mockextzoom00000000000000000002",
          userAgent: "Mozilla/5.0 Chrome/136.0",
          version: "1.0.0",
        }),
      );
      let mockExtZoomExecCount = 0;
      let mockExtZoomListTabsCount = 0;
      mockExtZoom.onFrame(({ opcode, payload }) => {
        if (opcode !== 0x1) return;
        const msg = JSON.parse(payload.toString("utf8"));
        if (msg.type === "list_tabs") {
          mockExtZoomListTabsCount += 1;
          mockExtZoom.sendText(
            JSON.stringify({
              id: msg.id,
              type: "result",
              payload: {
                ok: true,
                tabs: [{ id: 303, title: "Zoom", url: "https://app.zoom.us/wc/123", active: true }],
              },
            }),
          );
        } else if (msg.type === "exec_pipeline") {
          mockExtZoomExecCount += 1;
          mockExtZoom.sendText(
            JSON.stringify({
              id: msg.id,
              type: "result",
              payload: { ok: false, fallbackToUia: true, reason: "no_ready_web_tab", completedSteps: 0, steps: [], reads: {} },
            }),
          );
        }
      });
      await new Promise((r) => setTimeout(r, 40));
      const multiProfileRes = await hub.execPipeline({
        urlPattern: "2130503429357486288",
        steps: [{ action: "read_text", key: "xRead" }],
      });
      assert.equal(multiProfileRes.ok, true, `BUG-22 multi-profile routing failed: ${JSON.stringify(multiProfileRes)}`);
      assert.equal(multiProfileRes.tabId, 101);
      assert.equal(mockExtZoomExecCount, 0, "Zero-match Zoom profile must be skipped by pre-routing");

      const listTabsBeforeWarm = mockExtListTabsCount + mockExtZoomListTabsCount;
      const warmAffinityRes = await hub.execPipeline({
        tabId: 101,
        steps: [{ action: "read_text", key: "warmRead" }],
      });
      assert.equal(warmAffinityRes.ok, true);
      assert.equal(mockExtZoomExecCount, 0);
      assert.equal(
        mockExtListTabsCount + mockExtZoomListTabsCount,
        listTabsBeforeWarm,
        "Warm tabAffinity / tabsCache hit must make 0 extra list_tabs WS RPCs",
      );

      mockExtZoom.close();
      await new Promise((r) => setTimeout(r, 40));

      // 7. Peer mode (EADDRINUSE), peerAgent re-creation across peerHandles=0, & auto-promotion
      const prePeer = await ensureBridgeHub({
        port: hub.port,
        stateDir: tmpStateDir,
        extensionDir: tmpExtDir,
      });
      assert.equal(prePeer.mode, "peer");
      assert.equal((await prePeer.getStatus()).ok, true);
      await prePeer.close();

      const peer = await ensureBridgeHub({
        port: hub.port,
        stateDir: tmpStateDir,
        extensionDir: tmpExtDir,
      });
      assert.equal(peer.mode, "peer");
      assert.equal(peer.port, hub.port);

      let reconnectedExt = null;
      try {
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
        reconnectedExt = await connectRawWs({
          port: peer.port,
          pathWithQuery: `/ws?token=${peer.secret}`,
          headers: { Origin: "chrome-extension://mockext000000000000000000000001" },
        });
        assert.equal(reconnectedExt.upgraded, true);
        reconnectedExt.onFrame(({ opcode, payload }) => {
          if (opcode !== 0x1) return;
          const msg = JSON.parse(payload.toString("utf8"));
          if (msg.type === "exec_pipeline") {
            const uploadStep = (msg.payload?.steps || []).find((s) => s.action === "upload_file");
            if (uploadStep) {
              const sf = uploadStep.stagedFiles?.[0];
              (async () => {
                const evilRes = await httpProbe({
                  port: peer.port,
                  apiPath: `/api/staged-file?ticket=${encodeURIComponent(sf.ticket)}&offset=0&length=16`,
                  headers: {
                    Authorization: `Bearer ${peer.secret}`,
                    Origin: "https://evil.example",
                  },
                });
                const c1 = await fetch(
                  `http://127.0.0.1:${peer.port}/api/staged-file?ticket=${encodeURIComponent(sf.ticket)}&offset=0&length=4194304`,
                  {
                    headers: {
                      Authorization: `Bearer ${peer.secret}`,
                      Origin: "chrome-extension://mockext000000000000000000000001",
                    },
                  },
                );
                const c2 = await fetch(
                  `http://127.0.0.1:${peer.port}/api/staged-file?ticket=${encodeURIComponent(sf.ticket)}&offset=4194304&length=4194304`,
                  { headers: { Authorization: `Bearer ${peer.secret}` } },
                );
                const b1 = new Uint8Array(await c1.arrayBuffer());
                const b2 = new Uint8Array(await c2.arrayBuffer());
                reconnectedExt.sendText(
                  JSON.stringify({
                    id: msg.id,
                    type: "result",
                    payload: {
                      ok: true,
                      completedSteps: 1,
                      steps: [{ idx: 0, action: "upload_file", ok: true }],
                      reads: {
                        evilStatus: evilRes.statusCode,
                        c1Status: c1.status,
                        c2Status: c2.status,
                        totalBytes: b1.length + b2.length,
                        fileName: sf.fileName,
                        mimeType: sf.mimeType,
                        ticket: sf.ticket,
                      },
                    },
                  }),
                );
              })();
              return;
            }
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

        // Test staged upload_file ticket minting, multi-slice streaming, Origin check & auto-revocation
        const stagedTmpFile = path.join(tmpRoot, "staged-sample.pdf");
        fs.writeFileSync(stagedTmpFile, Buffer.alloc(4500000, 0x41));
        const stagedExec = await peer.execPipeline({
          steps: [{ action: "upload_file", query: "Attachment", filePath: stagedTmpFile }],
        });
        assert.equal(stagedExec.ok, true, `staged upload failed: ${JSON.stringify(stagedExec)}`);
        assert.equal(stagedExec.reads.evilStatus, 403);
        assert.equal(stagedExec.reads.c1Status, 200);
        assert.equal(stagedExec.reads.c2Status, 200);
        assert.equal(stagedExec.reads.totalBytes, 4500000);
        assert.equal(stagedExec.reads.fileName, "staged-sample.pdf");
        assert.equal(stagedExec.reads.mimeType, "application/pdf");
        const expiredRes = await httpProbe({
          port: peer.port,
          apiPath: `/api/staged-file?ticket=${encodeURIComponent(stagedExec.reads.ticket)}&offset=0&length=16`,
          headers: { Authorization: `Bearer ${peer.secret}` },
        });
        assert.equal(expiredRes.statusCode, 404);
      } finally {
        reconnectedExt?.close();
        await peer.close().catch(() => {});
      }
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
          if (p === "*") return true;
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
          if (p === '[aria-label*="@"]') return String(this.attributes["aria-label"] || "").includes("@");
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
      async executeScript({ target, func, args = [] }) {
        if (typeof globalThis.__mockChildFrameRunner === "function") {
          if (target?.allFrames === true) {
            return [
              { frameId: 0, result: func(...args) },
              globalThis.__mockChildFrameRunner(func, args),
            ];
          }
          if (target?.frameIds?.[0] === 2) {
            return [globalThis.__mockChildFrameRunner(func, args)];
          }
        }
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

    // 12. Regression check for allFrames: true + includeAria: true cross-origin child frame support
    const mockAcctAria = `Google Account: mock${String.fromCharCode(64)}local.test`;
    const ariaBtn = makeEl({ tagName: "button", id: "acct-btn", text: "", ariaLabel: mockAcctAria });
    allElements.push(ariaBtn);
    let childFrameClicked = false;
    globalThis.__mockChildFrameRunner = (fn, args = []) => {
      const src = String(fn);
      if (src.includes("pageReadTextStep")) {
        return { frameId: 2, result: "Child Payment Frame $5 verification" };
      }
      if (src.includes("pageReadFieldsStep")) {
        return {
          frameId: 2,
          result: [{ role: "input", label: "Card number", value: "", id: "cc-num", name: "cardnumber", disabled: false }],
        };
      }
      if (src.includes("pageClickStep") && args[0]?.query === "Bind Card") {
        childFrameClicked = true;
        return { frameId: 2, result: { ok: true, tagName: "BUTTON" } };
      }
      if (src.includes("pageClickStep")) {
        return { frameId: 2, result: { ok: false, reason: "click_target_not_found" } };
      }
      return { frameId: 2, result: true };
    };
    const allFramesRes = await executePipeline({
      steps: [
        { action: "read_text", key: "afText", allFrames: true, includeAria: true, maxChars: 2000 },
        { action: "read_fields", key: "afFields", allFrames: true },
        { action: "click", query: "Bind Card", allFrames: true },
      ],
    });
    assert.equal(allFramesRes.ok, true, `allFrames test failed: ${JSON.stringify(allFramesRes)}`);
    assert.ok(allFramesRes.reads.afText.includes(`[aria: ${mockAcctAria}]`));
    assert.match(allFramesRes.reads.afText, /---FRAME---/);
    assert.match(allFramesRes.reads.afText, /Child Payment Frame \$5 verification/);
    assert.ok(allFramesRes.reads.afFields.some((f) => f.id === "cc-num" && f.frameId === 2));
    assert.equal(childFrameClicked, true);

    // 13. Regression check for BUG-19: deep (7-level) nested survey wrapper label resolution + file inputs
    const deepInput = makeEl({ tagName: "input", id: "deep-phone-in", type: "text" });
    const wrap6 = makeEl({ tagName: "div", children: [deepInput] });
    const wrap5 = makeEl({ tagName: "div", children: [wrap6] });
    const wrap4 = makeEl({ tagName: "div", children: [wrap5] });
    const wrap3 = makeEl({ tagName: "div", children: [wrap4] });
    const wrap2 = makeEl({ tagName: "div", children: [wrap3] });
    const wrap1 = makeEl({ tagName: "div", children: [wrap2] });
    const qHead = makeEl({ tagName: "div", id: "deep-phone-lbl", text: "Team Phone" });
    const qCard = makeEl({ tagName: "div", id: "deep-phone-card", children: [qHead, wrap1] });

    const deepFileInput = makeEl({ tagName: "input", id: "deep-file-in", type: "file" });
    deepFileInput.files = [];
    const fWrap4 = makeEl({ tagName: "div", children: [deepFileInput] });
    const fWrap3 = makeEl({ tagName: "div", children: [fWrap4] });
    const fWrap2 = makeEl({ tagName: "div", children: [fWrap3] });
    const fWrap1 = makeEl({ tagName: "div", children: [fWrap2] });
    const fHead = makeEl({ tagName: "div", id: "deep-file-lbl", text: "Scheme Report PDF" });
    const fCard = makeEl({ tagName: "div", id: "deep-file-card", children: [fHead, fWrap1] });
    allElements.push(
      qCard,
      qHead,
      wrap1,
      wrap2,
      wrap3,
      wrap4,
      wrap5,
      wrap6,
      deepInput,
      fCard,
      fHead,
      fWrap1,
      fWrap2,
      fWrap3,
      fWrap4,
      deepFileInput,
    );

    const bug19Res = await executePipeline({
      steps: [
        { action: "read_fields", key: "deepFields" },
        { action: "type", query: "Team Phone", text: "13800138000" },
      ],
    });
    assert.equal(bug19Res.ok, true, `BUG-19 regression failed: ${JSON.stringify(bug19Res)}`);
    assert.equal(deepInput.value, "13800138000");
    assert.ok(bug19Res.reads.deepFields.some((f) => f.role === "input" && f.label.includes("Team Phone")));
    assert.ok(
      bug19Res.reads.deepFields.some((f) => f.role === "file" && f.label.includes("Scheme Report PDF")),
    );

    // 14. Regression check for BUG-20: chunked Engine A upload_file over 127.0.0.1 /api/staged-file
    const totalPayloadBytes = 4500000;
    const chunkBuf = Buffer.alloc(totalPayloadBytes, 0x5a);
    const chunkServer = http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer tok-chunk") {
        res.writeHead(401);
        res.end();
        return;
      }
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const offset = Number(u.searchParams.get("offset") || "0");
      const length = Number(u.searchParams.get("length") || "0");
      const slice = chunkBuf.subarray(offset, offset + length);
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": slice.length });
      res.end(slice);
    });
    await new Promise((resolve) => chunkServer.listen(0, "127.0.0.1", resolve));
    const chunkPort = chunkServer.address().port;
    globalThis.__cuaBridgeConfigOverride = { host: "127.0.0.1", port: chunkPort, token: "tok-chunk" };
    try {
      deepFileInput.dispatchedEvents.length = 0;
      const uploadRes = await executePipeline({
        steps: [
          {
            action: "upload_file",
            query: "Scheme Report PDF",
            stagedFiles: [
              {
                ticket: "tk-chunk-1",
                fileName: "report-sample.pdf",
                mimeType: "application/pdf",
                size: totalPayloadBytes,
                lastModified: 1700000000000,
              },
            ],
          },
        ],
      });
      assert.equal(uploadRes.ok, true, `BUG-20 upload_file failed: ${JSON.stringify(uploadRes)}`);
      assert.equal(deepFileInput.files.length, 1);
      assert.equal(deepFileInput.files[0].name, "report-sample.pdf");
      assert.equal(deepFileInput.files[0].size, totalPayloadBytes);
      assert.ok(deepFileInput.dispatchedEvents.includes("input"));
      assert.ok(deepFileInput.dispatchedEvents.includes("change"));
      assert.equal(windowUpdateCalls.length, 0, "Zero-Focus rule violated during BUG-20 upload_file");
    } finally {
      delete globalThis.__cuaBridgeConfigOverride;
      chunkServer.closeAllConnections?.();
      await new Promise((resolve) => chunkServer.close(resolve));
    }

    // 15. Regression check for BUG-24: in-flight loading OAuth tab must not trigger reload + cross-origin click navigation
    const origTabsGet = globalThis.chrome.tabs.get;
    const origTabsReload = globalThis.chrome.tabs.reload;
    const origExecScript = globalThis.chrome.scripting.executeScript;
    try {
      let loadingProbeStep = 0;
      let reloadCount = 0;
      let simUrl = "https://signin.example.local/oauth";
      let simStatus = "loading";
      globalThis.chrome.tabs.reload = async () => {
        reloadCount += 1;
      };
      globalThis.chrome.tabs.get = async (id) => {
        loadingProbeStep += 1;
        if (simStatus === "loading" && loadingProbeStep >= 3) {
          simStatus = "complete";
        }
        return { id, windowId: 1, url: simUrl, title: "OAuth", status: simStatus, discarded: false };
      };
      const waitLoadRes = await executePipeline({
        tabId: 77,
        steps: [{ action: "read_text", key: "loaded", maxChars: 100 }],
      });
      assert.equal(waitLoadRes.ok, true, `BUG-24 loading wait failed: ${JSON.stringify(waitLoadRes)}`);
      assert.equal(reloadCount, 0, "wakeTabIfNeeded must NOT call tabs.reload on non-discarded loading tab");

      simUrl = "https://example.local/free";
      simStatus = "complete";
      globalThis.chrome.tabs.get = async (id) => {
        if (simStatus === "loading") {
          simStatus = "complete";
        }
        return { id, windowId: 1, url: simUrl, title: "Nav", status: simStatus, discarded: false };
      };
      globalThis.chrome.scripting.executeScript = async ({ target, func, args = [] }) => {
        if (String(func).includes("pageClickStep") || String(func).includes("pageExecBatch")) {
          simUrl = "https://signin.example.local/oauth";
          simStatus = "loading";
          throw new Error("execute_script_timeout");
        }
        return await origExecScript({ target, func, args });
      };
      const crossNavRes = await executePipeline({
        tabId: 77,
        steps: [
          { action: "click", query: "Start" },
          { action: "read_text", key: "afterNav", maxChars: 100 },
        ],
      });
      assert.equal(crossNavRes.ok, true, `BUG-24 cross-origin click nav failed: ${JSON.stringify(crossNavRes)}`);
      assert.equal(crossNavRes.completedSteps, 2);
      assert.equal(crossNavRes.steps[0].ok, true);
    } finally {
      globalThis.chrome.tabs.get = origTabsGet;
      if (origTabsReload === undefined) delete globalThis.chrome.tabs.reload;
      else globalThis.chrome.tabs.reload = origTabsReload;
      globalThis.chrome.scripting.executeScript = origExecScript;
    }

    // 16. Hardening check (v1.0.7): open Shadow DOM click+read, 0-byte upload_file, & active-tab close_tab
    const shadowBtn = makeEl({ tagName: "button", id: "shadow-action-btn", text: "Shadow Confirm" });
    const shadowPanel = makeEl({ tagName: "div", id: "shadow-panel", text: "Shadow Panel Ready" });
    const shadowHost = makeEl({ tagName: "div", id: "shadow-host", text: "" });
    const shadowRoot = {
      host: shadowHost,
      children: [shadowPanel, shadowBtn],
      childNodes: [shadowPanel, shadowBtn],
      querySelectorAll: (sel) => {
        const parts = sel.split(",").map((s) => s.trim());
        return shadowRoot.children.filter((el) =>
          parts.some((p) => {
            if (p === "*") return true;
            if (p === "div") return el.tagName === "DIV";
            return el.matches(p);
          }),
        );
      },
      getElementById: (id) => shadowRoot.children.find((el) => el.id === id) || null,
    };
    shadowBtn.getRootNode = () => shadowRoot;
    shadowPanel.getRootNode = () => shadowRoot;
    shadowHost.shadowRoot = shadowRoot;
    allElements.push(shadowHost);

    globalThis.__cuaBridgeConfigOverride = { host: "127.0.0.1", port: 1, token: "tok-empty" };
    try {
      const v107Res = await executePipeline({
        steps: [
          { action: "click", query: "Shadow Confirm" },
          { action: "read_text", key: "shadowRead", maxChars: 400 },
          {
            action: "upload_file",
            query: "Scheme Report PDF",
            stagedFiles: [
              {
                ticket: "tk-empty",
                fileName: "empty.txt",
                mimeType: "text/plain",
                size: 0,
                lastModified: 1700000000000,
              },
            ],
          },
          { action: "close_tab" },
        ],
      });
      assert.equal(v107Res.ok, true, `v1.0.7 hardening check failed: ${JSON.stringify(v107Res)}`);
      assert.ok(clickedTargets.includes("shadow-action-btn"), "Open Shadow DOM button must be clicked");
      assert.ok(v107Res.reads.shadowRead.includes("Shadow Panel Ready"), "Open Shadow DOM text must be read");
      assert.equal(deepFileInput.files.length, 1);
      assert.equal(deepFileInput.files[0].name, "empty.txt");
      assert.equal(deepFileInput.files[0].size, 0);
      assert.ok(tabRemoveCalls.includes(77), "Active close_tab must remove target tab");
      assert.equal(v107Res.url, "", "Closing active target tab must clear finalTab cleanly");
    } finally {
      delete globalThis.__cuaBridgeConfigOverride;
    }
  } finally {
    delete globalThis.__cuaBridgeConfigOverride;
    delete globalThis.__mockChildFrameRunner;
    delete globalThis.chrome;
    delete globalThis.document;
    delete globalThis.window;
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
