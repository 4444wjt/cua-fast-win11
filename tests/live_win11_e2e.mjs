#!/usr/bin/env node
/**
 * Live Windows 11 Dual-Engine E2E Verification:
 * - Engine A: 100% silent background 5-step SPA execution while Chromium is SW_MINIMIZE in taskbar
 * - Hybrid Handoff: <input type="file"> stops cleanly with fallbackToUia=true, reason="file_dialog_requires_uia"
 * - Engine B: Win11 UIA Background-First + occlusion unocclude + Focus-Restore + Shell_TrayWnd (0x88) preservation
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { probeDesktopStateSync } from "../src/win32-guard.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const PORTAL_PORT = 18924;
const PORTAL_URL = `http://127.0.0.1:${PORTAL_PORT}/`;
const OUT_PATH = path.join(REPO_ROOT, "bench", "VERIFIED_DUAL_ENGINE_E2E.json");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

function findChromiumExe() {
  const localAppData =
    process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local");
  const pwDir = path.join(localAppData, "ms-playwright");
  if (fs.existsSync(pwDir)) {
    const dirs = fs
      .readdirSync(pwDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^chromium-\d+$/i.test(d.name))
      .sort((a, b) => {
        const na = Number(a.name.split("-")[1] || 0);
        const nb = Number(b.name.split("-")[1] || 0);
        return nb - na;
      });
    for (const d of dirs) {
      const exe = path.join(pwDir, d.name, "chrome-win64", "chrome.exe");
      if (fs.existsSync(exe)) return exe;
    }
  }
  const edgeExe = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  if (fs.existsSync(edgeExe)) return edgeExe;
  throw new Error("No Chromium/Edge executable found on Windows 11");
}

function httpGetJson(url, headers = {}, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          resolve({ status: res.statusCode, json: JSON.parse(text) });
        } catch {
          resolve({ status: res.statusCode, text });
        }
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP timeout: ${url}`));
    });
    req.on("error", reject);
  });
}

function runWin32Snippet(psBody) {
  const full = `
Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class LiveE2EWin{[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);[DllImport("user32.dll")]public static extern void SwitchToThisWindow(IntPtr h,bool f);[DllImport("user32.dll")]public static extern bool IsWindow(IntPtr h);[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();}'
${psBody}
`.trim();
  const res = spawnSync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", full],
    { windowsHide: true, encoding: "utf8", timeout: 8000 },
  );
  if (res.status !== 0) {
    throw new Error(`Win32 snippet failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout || "").trim();
}

function parseMcpToolJson(msg) {
  assert(!msg.error, `MCP error: ${JSON.stringify(msg.error)}`);
  const text = (msg.result?.content || [])
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
  return JSON.parse(text);
}

class McpStdioClient {
  constructor(envOverrides = {}) {
    this.seq = 0;
    this.pending = new Map();
    this.stderrLines = [];
    this.proc = spawn("node", [path.join(REPO_ROOT, "src", "mcp-spill-proxy.mjs")], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envOverrides },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stderr.on("data", (chunk) => {
      this.stderrLines.push(String(chunk));
    });
    this.rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.id !== undefined && m.id !== null) {
        const fn = this.pending.get(m.id);
        if (fn) {
          this.pending.delete(m.id);
          fn(m);
        }
      }
    });
  }

  rpc(method, params, timeoutMs = 45000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const tm = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);
      this.pending.set(id, (m) => {
        clearTimeout(tm);
        resolve(m);
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async close() {
    try {
      this.rl.close();
    } catch {}
    try {
      this.proc.stdin.end();
    } catch {}
    await sleep(300);
    try {
      this.proc.kill();
    } catch {}
  }
}

async function run() {
  let portalProc = null;
  let mcpClient = null;
  let chromeProc = null;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cua-fast-live-e2e-"));
  const tempUserDataDir = path.join(tempRoot, "profile");
  const tempStateDir = path.join(tempRoot, "state");
  const tempExtDir = path.join(tempRoot, "extension");
  fs.mkdirSync(tempUserDataDir, { recursive: true });
  fs.mkdirSync(tempStateDir, { recursive: true });
  fs.mkdirSync(tempExtDir, { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, "extension", "manifest.json"),
    path.join(tempExtDir, "manifest.json"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "extension", "background.js"),
    path.join(tempExtDir, "background.js"),
  );

  try {
    // 1. Allocate isolated ephemeral loopback bridge port (never touch live 17321 or repo bridge-config.json)
    const bridgePort = await getFreePort();

    // 2. Start portal_server.mjs on 127.0.0.1:18924
    portalProc = spawn("node", [path.join(REPO_ROOT, "bench", "portal_server.mjs"), "--port", String(PORTAL_PORT)], {
      cwd: REPO_ROOT,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let portalReady = false;
    for (let i = 0; i < 40; i++) {
      try {
        const h = await httpGetJson(`http://127.0.0.1:${PORTAL_PORT}/health`, {}, 1000);
        if (h.status === 200 && h.json?.ok) {
          portalReady = true;
          break;
        }
      } catch {}
      await sleep(100);
    }
    assert(portalReady, "Portal server failed to become healthy on 127.0.0.1:18924");

    // Record user's initial foreground HWND before launching browser
    const initialState = probeDesktopStateSync(0);

    // 3. Start mcp-spill-proxy.mjs on isolated bridge port/state/extension + verify 6-eager schema budget
    mcpClient = new McpStdioClient({
      CUA_FAST_BRIDGE_PORT: String(bridgePort),
      CUA_FAST_STATE_DIR: tempStateDir,
      CUA_FAST_EXTENSION_DIR: tempExtDir,
    });
    await mcpClient.rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "cua-fast-live-e2e", version: "1.0.0" },
    });
    mcpClient.notify("notifications/initialized");

    const cfgPath = path.join(tempExtDir, "bridge-config.json");
    let secret = "";
    for (let i = 0; i < 60; i++) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
        if (parsed?.token && parsed?.port === bridgePort) {
          secret = parsed.token;
          break;
        }
      } catch {}
      await sleep(50);
    }
    assert(secret, `Isolated bridge-config.json was not written on port ${bridgePort}`);

    const listMsg = await mcpClient.rpc("tools/list", {});
    const tools = listMsg.result?.tools || [];
    assert(tools.length >= 64, `Expected >= 64 tools, got ${tools.length}`);
    assert.equal(tools[0].name, "run_browser_pipeline");
    const top6Bytes = Buffer.byteLength(JSON.stringify(tools.slice(0, 6)), "utf8");
    assert(top6Bytes < 9500, `Expected top 6 eager schemas < 9500B, got ${top6Bytes}`);

    // 4. Launch isolated unbranded Chromium with isolated tempExtDir & loopback proxy bypass
    const browserExe = findChromiumExe();
    chromeProc = spawn(
      browserExe,
      [
        `--user-data-dir=${tempUserDataDir}`,
        `--disable-extensions-except=${tempExtDir}`,
        `--load-extension=${tempExtDir}`,
        "--no-proxy-server",
        "--proxy-bypass-list=<-loopback>",
        "--no-first-run",
        "--no-default-browser-check",
        "--window-size=1280,820",
        "about:blank",
      ],
      {
        windowsHide: false,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const chromePid = chromeProc.pid;
    assert(chromePid > 0, "Failed to launch isolated Chromium process");

    // 5. Wait for Chrome HWND and MV3 extension WebSocket registration
    let testHwnd = 0;
    let extConnected = false;
    let bridgeStatus = null;
    for (let i = 0; i < 60; i++) {
      if (!testHwnd) {
        const lwMsg = await mcpClient.rpc("tools/call", {
          name: "list_windows",
          arguments: { pid: chromePid, on_screen_only: false },
        });
        const lwSc = lwMsg.result?.structuredContent;
        const wins = Array.isArray(lwSc) ? lwSc : lwSc?.windows || [];
        const match =
          wins.find((w) => /cua-fast-win11|about:blank|New Tab|Chromium|Edge/i.test(w.title || "")) || wins[0];
        if (match?.window_id) {
          testHwnd = match.window_id;
        }
      }
      try {
        const stRes = await httpGetJson(
          `http://127.0.0.1:${bridgePort}/api/status`,
          { Authorization: `Bearer ${secret}` },
          1000,
        );
        if (stRes.status === 200 && (stRes.json?.connectedExtensions || 0) >= 1) {
          extConnected = true;
          bridgeStatus = stRes.json;
        }
      } catch {}
      if (testHwnd > 0 && extConnected) break;
      await sleep(150);
    }
    assert(testHwnd > 0, `Could not resolve Chrome HWND for PID=${chromePid}`);
    assert(extConnected, "MV3 extension did not connect to 127.0.0.1 bridge within timeout");

    // 6. Explicitly minimize testHwnd via SW_MINIMIZE (6) & guarantee valid foreground HWND != testHwnd
    runWin32Snippet(`[void][LiveE2EWin]::ShowWindow([IntPtr]${testHwnd}, 6)`);
    await sleep(300);
    let preState = probeDesktopStateSync(testHwnd);
    if (
      (preState.foregroundHwnd === 0 || preState.foregroundHwnd === testHwnd) &&
      initialState.foregroundHwnd > 0 &&
      initialState.foregroundHwnd !== testHwnd
    ) {
      runWin32Snippet(
        `$f=[IntPtr]${initialState.foregroundHwnd};if([LiveE2EWin]::IsWindow($f)){[void][LiveE2EWin]::SetForegroundWindow($f)}`,
      );
      await sleep(150);
      preState = probeDesktopStateSync(testHwnd);
    }
    assert.equal(preState.targetIsIconic, true, "Target Chromium window must be minimized (SW_MINIMIZE)");
    assert(preState.foregroundHwnd !== testHwnd, "Target minimized Chromium must NOT hold foreground focus");

    // 7. Live Test A: Engine A 100% silent background navigation + 5-step SPA pipeline WHILE MINIMIZED
    const tA0 = Date.now();
    const resAMsg = await mcpClient.rpc("tools/call", {
      name: "run_browser_pipeline",
      arguments: {
        mode: "auto",
        urlPattern: `127.0.0.1:${PORTAL_PORT}`,
        steps: [
          { action: "open_url", url: PORTAL_URL },
          { action: "click", query: "进入学堂" },
          { action: "click", query: "我听的课" },
          { action: "type", query: "搜索课程", text: "Java" },
          { action: "click", query: "面向对象程序设计（Java）" },
          { action: "click", query: "教学日志" },
          { action: "wait_text", pattern: "张教授" },
          { action: "read_text", key: "logText" },
        ],
      },
    });
    const tAOuterMs = Date.now() - tA0;
    const resA = parseMcpToolJson(resAMsg);
    const postStateA = probeDesktopStateSync(testHwnd);

    assert.equal(resA.ok, true, `Engine A failed: ${JSON.stringify(resA)}`);
    assert.equal(resA.routeUsed, "extension-background");
    assert(
      resA.reads?.logText?.includes("张教授") && resA.reads?.logText?.includes("第 12 周"),
      `Unexpected logText: ${resA.reads?.logText}`,
    );
    assert.equal(postStateA.targetIsIconic, true, "Chromium MUST stay minimized throughout Engine A");
    assert.equal(
      postStateA.foregroundHwnd,
      preState.foregroundHwnd,
      "Engine A MUST NOT steal foreground focus",
    );
    assert.equal(postStateA.trayTopMost, true, "Shell_TrayWnd must keep WS_EX_TOPMOST (0x88)");
    assert.equal(postStateA.overlayCount, 0, "Zero Cua.AgentCursorOverlay windows allowed");

    // 7b. Live Test A2: Engine A zero-focus chunked upload_file WHILE MINIMIZED
    const samplePdfPath = path.join(tempRoot, "lab-report-v107.pdf");
    fs.writeFileSync(samplePdfPath, Buffer.alloc(128 * 1024, 0x50));
    const tUpload0 = Date.now();
    const resUploadMsg = await mcpClient.rpc("tools/call", {
      name: "run_browser_pipeline",
      arguments: {
        mode: "auto",
        urlPattern: `127.0.0.1:${PORTAL_PORT}`,
        steps: [
          { action: "upload_file", query: "上传实验报告", filePath: samplePdfPath },
          { action: "wait_text", pattern: "已选择：lab-report-v107.pdf" },
          { action: "read_text", key: "uploadText" },
        ],
      },
    });
    const tUploadOuterMs = Date.now() - tUpload0;
    const resUpload = parseMcpToolJson(resUploadMsg);
    const postStateUpload = probeDesktopStateSync(testHwnd);
    assert.equal(resUpload.ok, true, `Minimized upload_file failed: ${JSON.stringify(resUpload)}`);
    assert.equal(resUpload.routeUsed, "extension-background");
    assert.equal(resUpload.focusStolen, false);
    assert(
      resUpload.reads?.uploadText?.includes("已选择：lab-report-v107.pdf"),
      `Unexpected uploadText: ${resUpload.reads?.uploadText}`,
    );
    assert.equal(postStateUpload.targetIsIconic, true, "Chromium MUST stay minimized during upload_file");
    assert.equal(
      postStateUpload.foregroundHwnd,
      preState.foregroundHwnd,
      "upload_file MUST NOT steal foreground focus",
    );
    assert.equal(postStateUpload.trayTopMost, true, "Shell_TrayWnd must keep WS_EX_TOPMOST during upload_file");
    assert.equal(postStateUpload.overlayCount, 0, "Zero overlays allowed during upload_file");

    // 8a. Accidental file-click guard (mode=auto) + raw boundary handoff diagnostic (mode=extension) while minimized
    const resAutoBlockMsg = await mcpClient.rpc("tools/call", {
      name: "run_browser_pipeline",
      arguments: {
        mode: "auto",
        urlPattern: `127.0.0.1:${PORTAL_PORT}`,
        steps: [{ action: "click", query: "上传实验报告" }],
      },
    });
    const resAutoBlock = parseMcpToolJson(resAutoBlockMsg);
    const postStateAutoBlock = probeDesktopStateSync(testHwnd);
    assert.equal(resAutoBlock.ok, false);
    assert.equal(resAutoBlock.fallbackToUia, false);
    assert.equal(resAutoBlock.reason, "file_dialog_requires_uia_use_upload_file_step");
    assert.equal(postStateAutoBlock.targetIsIconic, true, "Auto file-click guard must stay minimized");

    const resBoundaryMsg = await mcpClient.rpc("tools/call", {
      name: "run_browser_pipeline",
      arguments: {
        mode: "extension",
        urlPattern: `127.0.0.1:${PORTAL_PORT}`,
        steps: [{ action: "click", query: "上传实验报告" }],
      },
    });
    const resBoundary = parseMcpToolJson(resBoundaryMsg);
    const postStateBoundary = probeDesktopStateSync(testHwnd);
    assert.equal(resBoundary.ok, false);
    assert.equal(resBoundary.fallbackToUia, true);
    assert.equal(resBoundary.reason, "file_dialog_requires_uia");
    assert.equal(postStateBoundary.targetIsIconic, true, "File handoff must stay minimized and safe");

    // 8b. Live Test B: Engine B UIA Fallback + Occlusion Recovery + Focus-Restore + Tray Guard
    runWin32Snippet(`
[void][LiveE2EWin]::ShowWindow([IntPtr]${testHwnd}, 9)
Start-Sleep -Milliseconds 150
$prev = [IntPtr]${preState.foregroundHwnd}
if ($prev -ne [IntPtr]::Zero -and [LiveE2EWin]::IsWindow($prev)) {
  [void][LiveE2EWin]::SetForegroundWindow($prev)
  Start-Sleep -Milliseconds 80
  if ([LiveE2EWin]::GetForegroundWindow() -ne $prev) {
    [LiveE2EWin]::SwitchToThisWindow($prev, $false)
    [void][LiveE2EWin]::SetForegroundWindow($prev)
  }
}
`);
    await sleep(200);
    const preStateB = probeDesktopStateSync(testHwnd);

    const tB0 = Date.now();
    const resBMsg = await mcpClient.rpc("tools/call", {
      name: "run_browser_pipeline",
      arguments: {
        mode: "uia",
        pid: chromePid,
        window_id: testHwnd,
        restoreFocus: true,
        steps: [
          { action: "open_url", url: PORTAL_URL },
          { action: "click", query: "进入学堂" },
          { action: "read_text", key: "uiaText" },
        ],
      },
    });
    const tBOuterMs = Date.now() - tB0;
    const resB = parseMcpToolJson(resBMsg);
    await sleep(100);
    const postStateB = probeDesktopStateSync(testHwnd);

    assert.equal(resB.ok, true, `Engine B failed: ${JSON.stringify(resB)}`);
    assert(
      resB.reads?.uiaText?.includes("课程工作台") || resB.reads?.uiaText?.includes("我教的课"),
      `Unexpected Engine B uiaText: ${resB.reads?.uiaText}`,
    );
    assert.equal(postStateB.trayTopMost, true, "Shell_TrayWnd must remain WS_EX_TOPMOST (0x88) after Engine B");
    assert.equal(postStateB.overlayCount, 0, "Zero overlay windows allowed after Engine B");
    assert.equal(
      postStateB.foregroundHwnd,
      preStateB.foregroundHwnd,
      "Engine B restoreFocus=true must return foreground focus to caller window",
    );

    const summary = {
      ok: true,
      targetOs: "Windows 11",
      portalHtml: "bench/spa-portal.html",
      portalUrl: PORTAL_URL,
      schemaDiet: {
        totalTools: tools.length,
        top6Names: tools.slice(0, 6).map((t) => t.name),
        top6Bytes,
      },
      engineA_minimized: {
        ok: resA.ok,
        routeUsed: resA.routeUsed,
        outerMs: tAOuterMs,
        totalMs: resA.totalMs,
        stepsCount: resA.steps?.length || 0,
        steps: resA.steps,
        remainedMinimized: postStateA.targetIsIconic,
        focusStolen: postStateA.foregroundHwnd !== preState.foregroundHwnd,
        trayTopMost: postStateA.trayTopMost,
        trayExHex: postStateA.trayExHex,
        overlayCount: postStateA.overlayCount,
        readSnippet: resA.reads?.logText?.slice(0, 120) || "",
      },
      uploadFile_minimized: {
        ok: resUpload.ok,
        routeUsed: resUpload.routeUsed,
        outerMs: tUploadOuterMs,
        totalMs: resUpload.totalMs,
        remainedMinimized: postStateUpload.targetIsIconic,
        focusStolen: postStateUpload.foregroundHwnd !== preState.foregroundHwnd,
        trayTopMost: postStateUpload.trayTopMost,
        overlayCount: postStateUpload.overlayCount,
      },
      hybridBoundaryHandoff: {
        ok: true,
        triggeredOn: "input[type=file]",
        autoBlockedReason: resAutoBlock.reason,
        fallbackToUia: resBoundary.fallbackToUia,
        reason: resBoundary.reason,
        remainedMinimized: postStateBoundary.targetIsIconic,
      },
      engineB_uiaFallback: {
        ok: resB.ok,
        routeUsed: resB.routeUsed,
        outerMs: tBOuterMs,
        totalMs: resB.totalMs,
        steps: resB.steps,
        focusRestoredExact: postStateB.foregroundHwnd === preStateB.foregroundHwnd,
        trayTopMost: postStateB.trayTopMost,
        trayExHex: postStateB.trayExHex,
        overlayCount: postStateB.overlayCount,
      },
      extensionMeta: {
        connectedExtensions: bridgeStatus?.connectedExtensions || 0,
      },
    };

    fs.writeFileSync(OUT_PATH, JSON.stringify(summary, null, 2) + "\n", "utf8");
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    if (mcpClient) {
      await mcpClient.close();
    }
    if (chromeProc?.pid) {
      try {
        spawnSync("taskkill", ["/PID", String(chromeProc.pid), "/T", "/F"], {
          windowsHide: true,
          timeout: 5000,
        });
      } catch {}
    }
    if (portalProc) {
      try {
        portalProc.kill();
      } catch {}
    }
    await sleep(300);
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  }
}

run().catch((err) => {
  console.error("LIVE_E2E_FAILED:", err);
  process.exit(1);
});
