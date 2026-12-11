import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EAGER_TOOL_ORDER, RUN_BROWSER_PIPELINE_TOOL, getSpawnArgs } from "../src/mcp-spill-proxy.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROXY_PATH = path.resolve(__dirname, "..", "src", "mcp-spill-proxy.mjs");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function encodeMaskedClientFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  const maskKey = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(6);
    header[0] = 0x81;
    header[1] = 0x80 | len;
    maskKey.copy(header, 2);
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(8);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    maskKey.copy(header, 4);
  } else {
    header = Buffer.allocUnsafe(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    maskKey.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, masked]);
}

function connectMockExtension({ port, token, onExecPipeline }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString("base64");
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: `/ws?token=${encodeURIComponent(token)}`,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": wsKey,
        "Sec-WebSocket-Version": "13",
        Origin: "chrome-extension://mocktestextension0001",
      },
    });

    req.on("error", reject);
    req.on("response", (res) => {
      reject(new Error(`Mock WS unexpected HTTP status: ${res.statusCode}`));
    });

    req.on("upgrade", (res, socket, head) => {
      let rx = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      let readyResolve = null;
      const readyPromise = new Promise((r) => {
        readyResolve = r;
      });

      function sendJson(obj) {
        socket.write(encodeMaskedClientFrame(JSON.stringify(obj)));
      }

      function handleMsg(text) {
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (msg.type === "pong" && msg.id === "init-ping") {
          readyResolve?.();
          readyResolve = null;
          return;
        }
        if (msg.type === "exec_pipeline" && typeof msg.id === "string") {
          Promise.resolve(onExecPipeline(msg.payload))
            .then((result) => sendJson({ type: "result", id: msg.id, payload: result }))
            .catch((err) =>
              sendJson({
                type: "result",
                id: msg.id,
                payload: {
                  ok: false,
                  fallbackToUia: true,
                  reason: String(err?.message || err),
                  completedSteps: 0,
                  steps: [],
                  reads: {},
                },
              }),
            );
        }
      }

      function drain() {
        while (rx.length >= 2) {
          const b0 = rx[0];
          const b1 = rx[1];
          const opcode = b0 & 0x0f;
          const len7 = b1 & 0x7f;
          let off = 2;
          let plen = len7;
          if (len7 === 126) {
            if (rx.length < 4) break;
            plen = rx.readUInt16BE(2);
            off = 4;
          } else if (len7 === 127) {
            if (rx.length < 10) break;
            plen = Number(rx.readBigUInt64BE(2));
            off = 10;
          }
          if (rx.length < off + plen) break;
          const payload = rx.subarray(off, off + plen);
          rx = rx.subarray(off + plen);
          if (opcode === 0x1) {
            handleMsg(payload.toString("utf8"));
          } else if (opcode === 0x8) {
            socket.destroy();
            return;
          }
        }
      }

      socket.on("data", (chunk) => {
        rx = rx.length > 0 ? Buffer.concat([rx, chunk]) : chunk;
        drain();
      });

      if (rx.length > 0) drain();

      sendJson({
        type: "hello",
        extensionId: "mocktestextension0001",
        userAgent: "MockChrome/136",
        version: "1.0.0",
      });
      sendJson({ type: "ping", id: "init-ping" });

      readyPromise.then(() => {
        resolve({
          close() {
            try {
              socket.destroy();
            } catch {}
          },
        });
      });
    });

    req.end();
  });
}

function buildMockChildScript(logPath) {
  return `
const fs = require("node:fs");
const logPath = ${JSON.stringify(logPath)};
let buf = "";
let uiaOccludeAttempt = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function buildTools() {
  const mkSchema = (props, required = []) => ({
    type: "object",
    required,
    additionalProperties: false,
    properties: props,
  });
  return [
    { name: "click", description: "Click element", inputSchema: mkSchema({ pid: { type: "integer" } }) },
    {
      name: "list_windows",
      description: "List top-level windows",
      inputSchema: mkSchema({
        app: { type: "string", description: "App" },
        on_screen_only: { type: "boolean", description: "On screen" },
        pid: { type: "integer", description: "PID" },
        session: { type: "string", description: "Session" },
      }),
    },
    {
      name: "get_window_state",
      description: "Read window UIA tree",
      inputSchema: mkSchema({
        pid: { type: "integer", description: "PID" },
        window_id: { type: "integer", description: "HWND" },
        query: { type: "string", description: "Filter" },
        include_screenshot: { type: "boolean", description: "Screenshot" },
        full_output: { type: "boolean", description: "Full" },
      }),
    },
    {
      name: "verify_state",
      description: "Verify predicates",
      inputSchema: mkSchema({
        pid: { type: "integer", description: "PID" },
        window_id: { type: "integer", description: "HWND" },
        expect: { type: "array", description: "Predicates" },
      }, ["pid", "window_id", "expect"]),
    },
    {
      name: "run_steps",
      description: "Run ordered steps",
      inputSchema: mkSchema({
        pid: { type: "integer", description: "PID" },
        window_id: { type: "integer", description: "HWND" },
        steps: { type: "array", description: "Steps" },
      }, ["steps"]),
    },
    {
      name: "run_script",
      description: "Run sandboxed JS",
      inputSchema: mkSchema({
        script: { type: "string", description: "Script body" },
        timeout_ms: { type: "integer", description: "Timeout" },
        max_calls: { type: "integer", description: "Max calls" },
        session: { type: "string", description: "Session" },
      }, ["script"]),
    },
    { name: "type_text", description: "Type text", inputSchema: mkSchema({ text: { type: "string" } }) },
  ];
}

process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-cua", version: "1.0.0" } },
      });
    } else if (msg.method === "tools/list") {
      send({ jsonrpc: "2.0", id: msg.id, result: { tools: buildTools() } });
    } else if (msg.method === "tools/call") {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      fs.appendFileSync(logPath, JSON.stringify({ name, args, _meta: msg.params?._meta ?? null }) + "\\n", "utf8");

      if (name === "list_windows") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: "Found 1 window" }],
            structuredContent: {
              windows: [
                {
                  pid: 4242,
                  window_id: 99999999,
                  app_name: "Google Chrome",
                  title: "Portal Workspace - Google Chrome",
                  bounds: { x: 0, y: 0, width: 1280, height: 800 },
                  z_index: 10,
                  is_on_screen: true,
                  minimized: false,
                },
              ],
            },
          },
        });
      } else if (name === "get_window_state") {
        const text = args.query === "SPILL_TEST" ? "X".repeat(12000) : "- Window \\"Portal\\"";
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } });
      } else if (name === "run_script") {
        const script = String(args.script || "");
        if (!script.includes("const fastExt =")) {
          send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "Missing fastExt injection" }] } });
          continue;
        }
        if (script.includes("REQUIRE_MCP_META") && !msg.params?._meta?.agyReqId) {
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Missing required per-request MCP metadata" } });
          continue;
        }
        if (script.includes('"action":"native_uia"')) {
          const val = {
            ok: true,
            totalMs: 14,
            steps: [{ idx: 0, action: "native_uia", ms: 10, els: 95, deliveryUsed: "foreground" }],
            reads: { uiaDialog: "Uploaded report.pdf" },
            finalAddr: "portal.example.edu/upload",
            finalDocUrl: "https://portal.example.edu/upload",
            windowTitle: "Portal Workspace - Google Chrome",
          };
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [{ type: "text", text: "run_script: ok\\nreturn value: " + JSON.stringify(val) }],
              structuredContent: { ok: true, value: val },
            },
          });
        } else {
          uiaOccludeAttempt++;
          if (uiaOccludeAttempt === 1) {
            const val = { ok: false, reason: "chromium_occluded_no_dom", pid: 4242, wid: 99999999, totalElements: 18 };
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: "run_script: ok\\nreturn value: " + JSON.stringify(val) }],
                structuredContent: { ok: true, value: val },
              },
            });
          } else {
            const val = {
              ok: true,
              totalMs: 12,
              steps: [{ idx: 0, action: "click", ms: 8, els: 120, deliveryUsed: "background" }],
              reads: { uiaRead: "Dashboard Ready" },
              finalAddr: "portal.example.edu/home",
              finalDocUrl: "https://portal.example.edu/home",
              windowTitle: "Portal Workspace - Google Chrome",
            };
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: "run_script: ok\\nreturn value: " + JSON.stringify(val) }],
                structuredContent: { ok: true, value: val },
              },
            });
          }
        }
      } else {
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } });
      }
    }
  }
});
`;
}

function createRpcClient(child) {
  let buf = "";
  let nextId = 1;
  const pending = new Map();

  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve({ rawLine: line, msg });
      }
    }
  });

  function request(method, params = {}, timeoutMs = 15000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout for ${method} (id=${id})`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  return { request, notify };
}

async function runTests() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cua-fast-router-test-"));
  const stateDir = path.join(tempDir, "state");
  const extDir = path.join(tempDir, "ext");
  const localAppData = path.join(tempDir, "localappdata");
  const mockLogPath = path.join(tempDir, "child-calls.jsonl");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });

  let proxy = null;
  let mockWs = null;

  try {
    // Verify default spawn args include --no-overlay when test override & overlay env are unset
    const savedTestArgs = process.env.CUA_DRIVER_TEST_ARGS_JSON;
    const savedOverlay = process.env.CUA_DRIVER_OVERLAY;
    delete process.env.CUA_DRIVER_TEST_ARGS_JSON;
    delete process.env.CUA_DRIVER_OVERLAY;
    const defaultArgs = getSpawnArgs();
    assert.deepEqual(defaultArgs.slice(0, 2), ["mcp", "--no-overlay"], "Default spawn args inject --no-overlay");
    if (savedTestArgs !== undefined) process.env.CUA_DRIVER_TEST_ARGS_JSON = savedTestArgs;
    if (savedOverlay !== undefined) process.env.CUA_DRIVER_OVERLAY = savedOverlay;

    const port = await getFreePort();
    const childEnv = {
      ...process.env,
      LOCALAPPDATA: localAppData,
      CUA_DRIVER_BIN: process.execPath,
      CUA_DRIVER_TEST_ARGS_JSON: JSON.stringify(["-e", buildMockChildScript(mockLogPath)]),
      CUA_FAST_STATE_DIR: stateDir,
      CUA_FAST_EXTENSION_DIR: extDir,
      CUA_FAST_BRIDGE_PORT: String(port),
    };
    delete childEnv.CUA_FAST_DISABLE_BRIDGE;

    proxy = spawn(process.execPath, [PROXY_PATH], {
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
      windowsHide: true,
    });

    let stderrText = "";
    proxy.stderr.on("data", (c) => {
      stderrText += c.toString("utf8");
    });

    const rpc = createRpcClient(proxy);
    const initRes = await rpc.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.ok(initRes.msg.result, "Initialize succeeded");
    rpc.notify("notifications/initialized", {});

    // 1. tools/list: 6 eager tools, run_browser_pipeline first, <650B schema, total 6 eager <= 9000B
    const listRes = await rpc.request("tools/list", {});
    const tools = listRes.msg.result.tools;
    assert.equal(tools[0].name, "run_browser_pipeline", "run_browser_pipeline is first eager tool");
    assert.deepEqual(
      tools.slice(0, 6).map((t) => t.name),
      EAGER_TOOL_ORDER,
      "Top 6 eager tools match EAGER_TOOL_ORDER",
    );
    const pipelineSchemaBytes = Buffer.byteLength(JSON.stringify(RUN_BROWSER_PIPELINE_TOOL), "utf8");
    const top6Bytes = Buffer.byteLength(JSON.stringify(tools.slice(0, 6)), "utf8");
    assert.ok(pipelineSchemaBytes < 650, `run_browser_pipeline schema ${pipelineSchemaBytes} B < 650 B`);
    assert.ok(top6Bytes <= 9000, `Top 6 eager schemas ${top6Bytes} B <= 9000 B`);

    // 2. Engine B (mode: "uia"): occluded first -> unocclude retry -> succeeds with uia-background-first
    const uiaRes = await rpc.request("tools/call", {
      name: "run_browser_pipeline",
      arguments: {
        mode: "uia",
        steps: [{ action: "click", query: "Next" }],
      },
    });
    const uiaJson = JSON.parse(uiaRes.msg.result.content[0].text);
    assert.equal(uiaJson.ok, true, "Engine B retry succeeded");
    assert.equal(uiaJson.routeUsed, "uia-background-first", "Engine B reports uia-background-first");
    assert.equal(uiaJson.reads.uiaRead, "Dashboard Ready", "Engine B returns merged reads");

    // Verify child log recorded list_windows + 2 run_script calls (initial occluded + retry)
    const callsAfterUia = fs
      .readFileSync(mockLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.equal(
      callsAfterUia.filter((c) => c.name === "run_script").length,
      2,
      "Engine B retried run_script once after chromium_occluded_no_dom",
    );

    // 3. Engine A (extension-background): connect mock WS extension and verify 0 UIA child calls
    const cfgPath = path.join(extDir, "bridge-config.json");
    assert.ok(fs.existsSync(cfgPath), "bridge-config.json written to isolated CUA_FAST_EXTENSION_DIR");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(cfg.port, port, "bridge-config.json matches ephemeral port");

    let extScenario = "success";
    mockWs = await connectMockExtension({
      port: cfg.port,
      token: cfg.token,
      onExecPipeline(payload) {
        if (extScenario === "success") {
          return {
            ok: true,
            tabId: 101,
            windowId: 7,
            title: "Portal Workspace",
            url: "https://portal.example.edu/",
            completedSteps: payload.steps.length,
            steps: payload.steps.map((s, idx) => ({ idx, action: s.action, ms: 3 })),
            reads: { extRead: "Course List Loaded" },
            totalMs: 6,
          };
        }
        return {
          ok: false,
          fallbackToUia: true,
          reason: "file_dialog_requires_uia",
          completedSteps: 1,
          steps: [{ idx: 0, action: payload.steps[0].action, ms: 4 }],
          reads: { extStep0: "Dialog Opened" },
        };
      },
    });

    const childCallCountBeforeExt = fs.readFileSync(mockLogPath, "utf8").trim().split(/\r?\n/).length;
    const extRes = await rpc.request("tools/call", {
      name: "run_browser_pipeline",
      arguments: {
        mode: "auto",
        urlPattern: "https://portal.example.edu/*",
        steps: [
          { action: "click", query: "Courses" },
          { action: "read_text", key: "extRead" },
        ],
      },
    });
    const extJson = JSON.parse(extRes.msg.result.content[0].text);
    const childCallCountAfterExt = fs.readFileSync(mockLogPath, "utf8").trim().split(/\r?\n/).length;
    assert.equal(extJson.ok, true, "Engine A pipeline succeeded");
    assert.equal(extJson.routeUsed, "extension-background", "Engine A reports extension-background");
    assert.equal(extJson.focusStolen, false, "Engine A reports focusStolen: false");
    assert.equal(extJson.reads.extRead, "Course List Loaded", "Engine A returned reads");
    assert.equal(childCallCountAfterExt, childCallCountBeforeExt, "Engine A made 0 UIA child calls");

    // 4. Hybrid fallback (hybrid-extension-then-uia): step 0 in extension -> step 1 in UIA with merged reads
    extScenario = "hybrid";
    const hybridRes = await rpc.request("tools/call", {
      name: "run_browser_pipeline",
      arguments: {
        mode: "auto",
        steps: [
          { action: "click", query: "Upload" },
          { action: "native_uia", tool: "type_text", args: { text: "report.pdf" } },
        ],
      },
    });
    const hybridJson = JSON.parse(hybridRes.msg.result.content[0].text);
    assert.equal(hybridJson.ok, true, "Hybrid fallback succeeded");
    assert.equal(hybridJson.routeUsed, "hybrid-extension-then-uia", "Hybrid reports hybrid-extension-then-uia");
    assert.equal(hybridJson.reads.extStep0, "Dialog Opened", "Merged extension read preserved");
    assert.equal(hybridJson.reads.uiaDialog, "Uploaded report.pdf", "Merged UIA read preserved");
    assert.equal(hybridJson.steps.length, 2, "Combined extension + UIA step logs have length 2");

    const callsAfterHybrid = fs
      .readFileSync(mockLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .slice(childCallCountAfterExt)
      .map((l) => JSON.parse(l));
    const hybridScriptCall = callsAfterHybrid.find((c) => c.name === "run_script");
    assert.ok(hybridScriptCall, "Hybrid invoked UIA run_script");
    assert.ok(
      hybridScriptCall.args.script.includes('[{"action":"native_uia"'),
      "Hybrid delegated only remainingSteps (steps.slice(1)) to UIA",
    );
    assert.ok(
      !hybridScriptCall.args.script.includes('"query":"Upload"'),
      "Hybrid did not re-run step 0 in UIA",
    );

    // 4b. Accidental file-input click without native_uia stays in Engine A and never steals foreground
    const childCallsBeforeBlock = fs.readFileSync(mockLogPath, "utf8").trim().split(/\r?\n/).length;
    const blockedRes = await rpc.request("tools/call", {
      name: "run_browser_pipeline",
      arguments: {
        mode: "auto",
        steps: [{ action: "click", query: "Upload" }],
      },
    });
    const blockedJson = JSON.parse(blockedRes.msg.result.content[0].text);
    const childCallsAfterBlock = fs.readFileSync(mockLogPath, "utf8").trim().split(/\r?\n/).length;
    assert.equal(blockedJson.ok, false);
    assert.equal(blockedJson.routeUsed, "extension-background");
    assert.equal(blockedJson.focusStolen, false);
    assert.equal(blockedJson.fallbackToUia, false);
    assert.equal(blockedJson.reason, "file_dialog_requires_uia_use_upload_file_step");
    assert.equal(childCallsAfterBlock, childCallsBeforeBlock, "Blocked file-click must make 0 UIA child calls");

    // 4c. BUG-23: callChildTool preserves incoming msg.params._meta for internal child calls
    const childCallsBeforeMeta = fs.readFileSync(mockLogPath, "utf8").trim().split(/\r?\n/).length;
    const metaRes = await rpc.request("tools/call", {
      name: "run_browser_pipeline",
      _meta: { agyReqId: "req-v239" },
      arguments: {
        mode: "uia",
        steps: [{ action: "click", query: "REQUIRE_MCP_META" }],
      },
    });
    assert.ok(!metaRes.msg.error, `BUG-23 meta call returned JSON-RPC error: ${JSON.stringify(metaRes.msg.error)}`);
    const metaJson = JSON.parse(metaRes.msg.result.content[0].text);
    assert.equal(metaJson.ok, true, `BUG-23 Engine B _meta forwarding failed: ${JSON.stringify(metaJson)}`);
    const callsAfterMeta = fs
      .readFileSync(mockLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .slice(childCallsBeforeMeta)
      .map((l) => JSON.parse(l));
    assert.ok(callsAfterMeta.some((c) => c.name === "list_windows" && c._meta?.agyReqId === "req-v239"), "list_windows received _meta.agyReqId");
    assert.ok(callsAfterMeta.some((c) => c.name === "run_script" && c._meta?.agyReqId === "req-v239"), "run_script received _meta.agyReqId");

    // 4d. v1.0.7 single-hop 0-extension fallback routes cleanly to Engine B (uia-background-first)
    mockWs.close();
    mockWs = null;
    await new Promise((r) => setTimeout(r, 80));
    const fallbackRes = await rpc.request("tools/call", {
      name: "run_browser_pipeline",
      arguments: {
        mode: "auto",
        steps: [{ action: "click", query: "OfflineButton" }],
      },
    });
    const fallbackJson = JSON.parse(fallbackRes.msg.result.content[0].text);
    assert.equal(fallbackJson.ok, true, `0-extension fallback failed: ${JSON.stringify(fallbackJson)}`);
    assert.equal(fallbackJson.routeUsed, "uia-background-first", "0-extension auto mode uses uia-background-first");
    assert.equal(fallbackJson.reads.uiaRead, "Dashboard Ready", "0-extension fallback executed Engine B");

    // 5. Spill-to-disk test: 12,000 B payload -> inline <= 8500 B + spill file inside temp LOCALAPPDATA
    const spillRes = await rpc.request("tools/call", {
      name: "get_window_state",
      arguments: { pid: 4242, window_id: 99999999, query: "SPILL_TEST" },
    });
    const inlineBytes = Buffer.byteLength(spillRes.rawLine + "\n", "utf8");
    assert.ok(inlineBytes <= 8500, `Spilled inline frame ${inlineBytes} B <= 8500 B`);
    const spillText = spillRes.msg.result.content[0].text;
    const spillMatch = /Full output saved:\s*([^\r\n]+?)\s*\(read line ranges/.exec(spillText);
    assert.ok(spillMatch, "Spill footer includes Full output saved path");
    const spillFilePath = path.resolve(spillMatch[1]);
    assert.ok(
      spillFilePath.toLowerCase().startsWith(localAppData.toLowerCase()),
      "Spill file written inside isolated temp LOCALAPPDATA",
    );
    const diskContent = fs.readFileSync(spillFilePath, "utf8");
    assert.equal(diskContent, "X".repeat(12000), "Spill file preserves lossless 12,000 B payload");

    console.log(
      JSON.stringify(
        {
          ok: true,
          tests: 5,
          pipelineSchemaBytes,
          top6Bytes,
          inlineSpillBytes: inlineBytes,
          stderr: stderrText.trim() || null,
        },
        null,
        2,
      ),
    );
  } finally {
    if (mockWs) mockWs.close();
    if (proxy && proxy.exitCode === null && proxy.signalCode === null) {
      try {
        proxy.stdin.end();
      } catch {}
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try {
            proxy.kill();
          } catch {}
          resolve();
        }, 1500);
        proxy.once("close", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
