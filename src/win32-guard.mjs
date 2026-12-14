import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PS_TIMEOUT_MS = 4500;
// A cold PowerShell probe must start .NET and compile the Win32 declarations with Add-Type.
const PS_PROBE_TIMEOUT_MS = 10000;
// A cold native probe may need to load the CLR on a fresh Windows runner.
// Keep mutating operations and the warm pipe on their existing budgets.
const NATIVE_PROBE_TIMEOUT_MS = 10000;
const powershellFailureChannel = channel("cua-fast-win11.win32-guard.powershell-failure");

const WIN32_TYPE_DEF = [
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class CuaFastWin32Guard {",
  '  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);',
  '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);',
  '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
  '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);',
  '  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool f);',
  '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern IntPtr FindWindowEx(IntPtr p, IntPtr a, string c, string t);',
  '  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);',
  '  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr ins, int x, int y, int cx, int cy, uint f);',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);',
  '  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
  '  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);',
  '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);',
  '  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }',
  '  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);',
  '  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);',
  "}",
].join("\n");

const WIN32_PREAMBLE = `
$sig = @'
${WIN32_TYPE_DEF}
'@
if (-not ("CuaFastWin32Guard" -as [type])) {
  Add-Type -TypeDefinition $sig -ErrorAction Stop
}
function Invoke-ForceForeground([IntPtr]$target) {
  if ($target -eq [IntPtr]::Zero -or -not [CuaFastWin32Guard]::IsWindow($target)) {
    return $false
  }
  if ([CuaFastWin32Guard]::GetForegroundWindow() -eq $target) {
    return $true
  }
  $curFg = [CuaFastWin32Guard]::GetForegroundWindow()
  [uint32]$fgPid = 0
  $fgTid = if ($curFg -ne [IntPtr]::Zero) { [CuaFastWin32Guard]::GetWindowThreadProcessId($curFg, [ref]$fgPid) } else { [uint32]0 }
  $myTid = [CuaFastWin32Guard]::GetCurrentThreadId()
  $attached = $false
  if ($fgTid -ne 0 -and $fgTid -ne $myTid) {
    $attached = [CuaFastWin32Guard]::AttachThreadInput($fgTid, $myTid, $true)
  }
  try {
    [void][CuaFastWin32Guard]::SetWindowPos($target, [IntPtr](-1), 0, 0, 0, 0, 0x0043)
    [void][CuaFastWin32Guard]::SetWindowPos($target, [IntPtr](-2), 0, 0, 0, 0, 0x0043)
    [void][CuaFastWin32Guard]::BringWindowToTop($target)
    [void][CuaFastWin32Guard]::SetForegroundWindow($target)
    Start-Sleep -Milliseconds 50
    if ([CuaFastWin32Guard]::GetForegroundWindow() -ne $target) {
      [CuaFastWin32Guard]::SwitchToThisWindow($target, $true)
      [void][CuaFastWin32Guard]::SetForegroundWindow($target)
      Start-Sleep -Milliseconds 60
    }
  } finally {
    if ($attached) {
      [void][CuaFastWin32Guard]::AttachThreadInput($fgTid, $myTid, $false)
    }
  }
  return ([CuaFastWin32Guard]::GetForegroundWindow() -eq $target)
}
`.trim();

function runPowerShellJson(psBody, timeoutMs) {
  if (process.platform !== "win32") return null;
  const fullCmd = `${WIN32_PREAMBLE}\n${psBody}`;
  let reason = "invalid_json";
  try {
    const res = spawnSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", fullCmd],
      { windowsHide: true, timeout: timeoutMs, encoding: "utf8" },
    );
    if (res.error) {
      reason = res.error.code || "spawn_failed";
    } else if (!res.stdout) {
      reason = `no_output (exit ${res.status})`;
    } else {
      const lines = String(res.stdout).split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (line.startsWith("{") && line.endsWith("}")) return JSON.parse(line);
      }
    }
  } catch {}
  if (powershellFailureChannel.hasSubscribers) powershellFailureChannel.publish({ reason, timeoutMs });
  return null;
}

const helperSource = new URL("./win32-guard.cs", import.meta.url);
const exeName = "cua-win32-guard-v1.exe";
const routeChannel = channel("cua-fast-win11.win32-guard.route");
const nativeFailureChannel = channel("cua-fast-win11.win32-guard.native-failure");

function nativeProcessError(stage, res) {
  return Object.assign(new Error(stage), {
    code: res.error?.code,
    status: res.status,
    signal: res.signal,
  });
}
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const sleepArray = new Int32Array(new SharedArrayBuffer(4));
const sleepMs = (ms) => Atomics.wait(sleepArray, 0, 0, ms);
let cachedBuild, pipePrefix, resolvedPipeName;

function nativeBuild() {
  const { mtimeNs, size } = fs.statSync(helperSource, { bigint: true });
  if (cachedBuild?.mtimeNs !== mtimeNs || cachedBuild.size !== size) {
    const source = fs.readFileSync(helperSource, "utf8");
    cachedBuild = { source, hash: sha256(source), mtimeNs, size };
  }
  return cachedBuild;
}

function ensureCompiled({ source, hash }) {
  const bin = path.join(process.env.LOCALAPPDATA, "cua-fast-win11", "bin");
  const exe = path.join(bin, exeName), stamp = exe + ".sha256";
  function current() {
    try {
      return fs.readFileSync(stamp, "utf8") === hash + ":" + sha256(fs.readFileSync(exe));
    } catch { return false; }
  }
  if (current()) return exe;
  fs.mkdirSync(bin, { recursive: true });
  const stage = fs.mkdtempSync(path.join(bin, ".guard-build-"));
  const cs = path.join(stage, "guard.cs"), built = path.join(stage, exeName);
  const stagedStamp = path.join(stage, "stamp");
  try {
    fs.writeFileSync(cs, source.replace('"__CUA_SOURCE_SHA256__"', JSON.stringify(hash)), "utf8");
    const csc = path.join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    const res = spawnSync(csc, ["/nologo", "/optimize+", "/target:exe", "/r:System.Runtime.Serialization.dll",
      "/out:" + built, cs], { windowsHide: true, timeout: 10000, encoding: "utf8" });
    if (res.error || res.status !== 0) throw nativeProcessError("guard_compile_failed", res);
    fs.writeFileSync(stagedStamp, hash + ":" + sha256(fs.readFileSync(built)));
    try {
      fs.renameSync(built, exe);
      fs.renameSync(stagedStamp, stamp);
    } catch (err) {
      if (!current()) throw err; // another cold client can publish the same revision first
    }
    return exe;
  } finally {
    // Only these three uniquely staged files are ours; never remove a shared bin directory.
    for (const file of [cs, built, stagedStamp]) fs.rmSync(file, { force: true });
    fs.rmdirSync(stage);
  }
}

function pipeCall(name, json) {
  let fd = null;
  let lastOpenErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fd = fs.openSync("\\\\.\\pipe\\" + name, "r+");
      break;
    } catch (err) {
      lastOpenErr = err;
      if (err?.code === "EBUSY" && attempt < 3) {
        sleepMs(6);
        continue;
      }
      throw err;
    }
  }
  if (fd === null) throw lastOpenErr || new Error("guard_pipe_open");
  let wrote = false;
  try {
    const line = Buffer.from(json + "\n");
    for (let pos = 0; pos < line.length;) {
      const n = fs.writeSync(fd, line, pos, line.length - pos, null);
      if (!n) throw new Error("guard_pipe_write");
      pos += n;
    }
    wrote = true;
    const chunks = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(4096);
    while (total < 65536) {
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, 65536 - total), null);
      if (!n) break;
      const lf = chunk.subarray(0, n).indexOf(10);
      if (lf !== -1) {
        chunks.push(Buffer.from(chunk.subarray(0, lf)));
        return JSON.parse(Buffer.concat(chunks, total + lf).toString("utf8"));
      }
      chunks.push(Buffer.from(chunk.subarray(0, n)));
      total += n;
    }
    const err = new Error("guard_pipe_incomplete");
    err.afterWrite = wrote;
    throw err;
  } catch (err) {
    if (err && typeof err === "object" && err.afterWrite === undefined) {
      err.afterWrite = wrote;
    }
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

function nativeReply(route, op, reply) {
  // Transport errors and private protocol messages must never escape as a public guard result.
  const valid = op === "probe" ? typeof reply?.foregroundHwnd === "number" : typeof reply?.ok === "boolean";
  if (!valid) throw new Error("guard_invalid_reply");
  if (reply && typeof reply === "object") delete reply.desktopTag;
  if (routeChannel.hasSubscribers) routeChannel.publish(route);
  return reply;
}

function runGuardJson(request, psBody, timeoutMs = PS_TIMEOUT_MS) {
  if (process.env.CUA_WIN32_PS_FALLBACK !== "1") {
    const start = performance.now();
    let stage = "prepare";
    try {
      const build = nativeBuild();
      pipePrefix ??= "cua-win32-guard-" + os.userInfo().username.replace(/[^a-z0-9_-]/gi, "_") + "-v1";
      const json = JSON.stringify({ ...request, build: build.hash, timeoutMs });
      if (resolvedPipeName) {
        stage = "pipe";
        let pipeDispatched = false;
        try {
          pipeDispatched = true;
          const reply = pipeCall(resolvedPipeName, json);
          if (!reply?.guardStale) return nativeReply("pipe", request.op, reply);
          resolvedPipeName = undefined;
          pipeDispatched = false;
        } catch (err) {
          resolvedPipeName = undefined;
          if ((err?.afterWrite || (pipeDispatched && err?.message === "guard_invalid_reply")) && request.op !== "probe") {
            return { ok: false, reason: "guard_pipe_post_write_eof" };
          }
          if (err?.code !== "ENOENT" && err?.code !== "EBUSY" && err?.code !== "EPIPE") throw err;
        }
      }
      stage = "compile";
      const exe = ensureCompiled(build);
      stage = "once";
      const onceTimeout = request.op === "probe" ? NATIVE_PROBE_TIMEOUT_MS : timeoutMs;
      const res = spawnSync(exe, ["--once", Buffer.from(json).toString("base64")], {
        windowsHide: true, encoding: "utf8", timeout: onceTimeout, maxBuffer: 4096,
      });
      if (res.error || res.status !== 0) {
        if (request.op !== "probe" && res.error?.code === "ETIMEDOUT") {
          return { ok: false, reason: "guard_once_timeout" };
        }
        throw nativeProcessError("guard_once_failed", res);
      }
      stage = "decode";
      const onceReply = JSON.parse(res.stdout);
      stage = "validate";
      if (request.op === "probe" && typeof onceReply?.foregroundHwnd !== "number") {
        throw new Error("guard_invalid_reply");
      }
      stage = "warm_pipe";
      const tag = typeof onceReply?.desktopTag === "string" && onceReply.desktopTag ? onceReply.desktopTag : "default";
      const targetPipe = pipePrefix + "-" + tag;
      const warmProbe = JSON.stringify({ op: "probe", hwnd: 0, build: build.hash, timeoutMs: 500 });
      let pipeReady = false;
      let pipeBusy = false;
      try {
        const probeReply = pipeCall(targetPipe, warmProbe);
        if (!probeReply?.guardStale) pipeReady = true;
      } catch (err) {
        if (err?.code === "EBUSY") pipeBusy = true;
      }
      if (!pipeReady) {
        if (!pipeBusy) {
          const child = spawn(exe, ["--daemon", targetPipe], { windowsHide: true, detached: true, stdio: "ignore" });
          child.on("error", () => {});
          child.unref();
        }
        for (let elapsed = 0; elapsed < 250; elapsed += 8) {
          sleepMs(8);
          try {
            const probeReply = pipeCall(targetPipe, warmProbe);
            if (!probeReply?.guardStale) {
              pipeReady = true;
              break;
            }
          } catch {}
        }
      }
      if (pipeReady) resolvedPipeName = targetPipe;
      return nativeReply("once", request.op, onceReply);
    } catch (err) {
      // Report only structured diagnostics, never subprocess output or local paths.
      if (nativeFailureChannel.hasSubscribers) {
        nativeFailureChannel.publish({
          stage,
          elapsedMs: Math.round(performance.now() - start),
          code: err?.code ?? err?.name,
          status: err?.status ?? null,
          signal: err?.signal ?? null,
        });
      }
    }
  }
  const reply = runPowerShellJson(psBody, request.op === "probe" ? PS_PROBE_TIMEOUT_MS : timeoutMs);
  if (reply && routeChannel.hasSubscribers) routeChannel.publish("powershell");
  return reply;
}

function normalizeHwnd(val) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

/**
 * Probe current Win11 foreground window, optional target window, Shell_TrayWnd topmost state,
 * and visible Cua.AgentCursorOverlay count without changing desktop state.
 */
export function probeDesktopStateSync(targetHwnd = 0) {
  const tHwnd = normalizeHwnd(targetHwnd);
  const fallback = {
    foregroundHwnd: 0,
    targetHwnd: tHwnd,
    targetIsIconic: false,
    targetVisible: false,
    trayHwnd: 0,
    trayVisible: false,
    trayExHex: "0x0",
    trayTopMost: false,
    overlayCount: 0,
    hasCursor: false,
    cursorX: 0,
    cursorY: 0,
  };
  if (process.platform !== "win32") return fallback;

  const psBody = `
$fg = [CuaFastWin32Guard]::GetForegroundWindow().ToInt64()
$t = [IntPtr]${tHwnd}
$tValid = ($t -ne [IntPtr]::Zero) -and [CuaFastWin32Guard]::IsWindow($t)
$tIconic = if ($tValid) { [CuaFastWin32Guard]::IsIconic($t) } else { $false }
$tVis = if ($tValid) { [CuaFastWin32Guard]::IsWindowVisible($t) } else { $false }
$tr = [CuaFastWin32Guard]::FindWindowEx([IntPtr]::Zero, [IntPtr]::Zero, "Shell_TrayWnd", $null)
$trHwnd = $tr.ToInt64()
$trVis = if ($tr -ne [IntPtr]::Zero) { [CuaFastWin32Guard]::IsWindowVisible($tr) } else { $false }
$ex = if ($tr -ne [IntPtr]::Zero) { [CuaFastWin32Guard]::GetWindowLong($tr, -20) } else { 0 }
$exHex = "0x" + ([uint32]$ex).ToString("x")
$topMost = (($ex -band 0x8) -ne 0)
$ovCount = 0
$ov = [IntPtr]::Zero
while (($ov = [CuaFastWin32Guard]::FindWindowEx([IntPtr]::Zero, $ov, "Cua.AgentCursorOverlay", $null)) -ne [IntPtr]::Zero) {
  if ([CuaFastWin32Guard]::IsWindowVisible($ov)) { $ovCount++ }
}
$pt = New-Object CuaFastWin32Guard+POINT
$hasCur = [CuaFastWin32Guard]::GetCursorPos([ref]$pt)
$curX = if ($hasCur) { [int]$pt.X } else { 0 }
$curY = if ($hasCur) { [int]$pt.Y } else { 0 }
Write-Output (@{
  foregroundHwnd = $fg
  targetHwnd = [long]${tHwnd}
  targetIsIconic = $tIconic
  targetVisible = $tVis
  trayHwnd = $trHwnd
  trayVisible = $trVis
  trayExHex = $exHex
  trayTopMost = $topMost
  overlayCount = $ovCount
  hasCursor = $hasCur
  cursorX = $curX
  cursorY = $curY
} | ConvertTo-Json -Compress)
`.trim();

  const parsed = runGuardJson({ op: "probe", hwnd: tHwnd }, psBody);
  if (!parsed || typeof parsed !== "object") return fallback;
  const hasCursor = Boolean(parsed.hasCursor);
  return {
    foregroundHwnd: Number(parsed.foregroundHwnd) || 0,
    targetHwnd: tHwnd,
    targetIsIconic: Boolean(parsed.targetIsIconic),
    targetVisible: Boolean(parsed.targetVisible),
    trayHwnd: Number(parsed.trayHwnd) || 0,
    trayVisible: Boolean(parsed.trayVisible),
    trayExHex: typeof parsed.trayExHex === "string" ? parsed.trayExHex : "0x0",
    trayTopMost: Boolean(parsed.trayTopMost),
    overlayCount: Number(parsed.overlayCount) || 0,
    hasCursor,
    cursorX: hasCursor && Number.isFinite(Number(parsed.cursorX)) ? Math.trunc(Number(parsed.cursorX)) : 0,
    cursorY: hasCursor && Number.isFinite(Number(parsed.cursorY)) ? Math.trunc(Number(parsed.cursorY)) : 0,
  };
}

/**
 * Unocclude a Chromium/Win32 HWND on Windows 11, suppress any visible Cua.AgentCursorOverlay,
 * and restore Shell_TrayWnd WS_EX_TOPMOST (0x8) if stripped.
 */
export function unoccludeHwndSync(hwndNum, opts = {}) {
  const target = normalizeHwnd(hwndNum);
  const restoreIfMinimized = Boolean(opts?.restoreIfMinimized);
  const timeoutMs =
    Number.isFinite(Number(opts?.timeoutMs)) && Number(opts.timeoutMs) > 0
      ? Math.min(Math.trunc(Number(opts.timeoutMs)), PS_TIMEOUT_MS)
      : PS_TIMEOUT_MS;

  if (process.platform !== "win32" || target <= 0) {
    return {
      ok: false,
      reason: "invalid_hwnd",
      hwnd: target,
      overlaysHidden: 0,
      taskbarRestored: false,
      taskbarTopMost: false,
    };
  }

  const psBody = `
$h = [IntPtr]${target}
$valid = [CuaFastWin32Guard]::IsWindow($h)
$wasMinimized = if ($valid) { [CuaFastWin32Guard]::IsIconic($h) } else { $false }
$fgOk = $false
$reason = $null
if (-not $valid) {
  $reason = "invalid_hwnd"
} elseif ($wasMinimized -and -not ${restoreIfMinimized ? "$true" : "$false"}) {
  $reason = "window_minimized"
} else {
  if ($wasMinimized) {
    [void][CuaFastWin32Guard]::ShowWindow($h, 9)
    Start-Sleep -Milliseconds 80
  }
  $fgOk = Invoke-ForceForeground $h
  Start-Sleep -Milliseconds 220
}
$nowFg = [CuaFastWin32Guard]::GetForegroundWindow().ToInt64()
$ovHidden = 0
$ov = [IntPtr]::Zero
while (($ov = [CuaFastWin32Guard]::FindWindowEx([IntPtr]::Zero, $ov, "Cua.AgentCursorOverlay", $null)) -ne [IntPtr]::Zero) {
  if ([CuaFastWin32Guard]::IsWindowVisible($ov)) {
    [void][CuaFastWin32Guard]::ShowWindow($ov, 0)
    $ovHidden++
  }
}
$tr = [CuaFastWin32Guard]::FindWindowEx([IntPtr]::Zero, [IntPtr]::Zero, "Shell_TrayWnd", $null)
$trayRestored = $false
$trayTopMost = $false
$trayExHex = "0x0"
if ($tr -ne [IntPtr]::Zero) {
  $ex = [CuaFastWin32Guard]::GetWindowLong($tr, -20)
  if (($ex -band 0x8) -eq 0) {
    [void][CuaFastWin32Guard]::SetWindowPos($tr, [IntPtr](-1), 0, 0, 0, 0, 0x0053)
    $trayRestored = $true
    $ex = [CuaFastWin32Guard]::GetWindowLong($tr, -20)
  }
  $trayTopMost = (($ex -band 0x8) -ne 0)
  $trayExHex = "0x" + ([uint32]$ex).ToString("x")
}
Write-Output (@{
  ok = ($valid -and ($nowFg -eq ${target}))
  reason = $reason
  hwnd = [long]${target}
  setForegroundOk = $fgOk
  nowFg = $nowFg
  isForeground = ($nowFg -eq ${target})
  wasMinimized = $wasMinimized
  overlaysHidden = $ovHidden
  taskbarRestored = $trayRestored
  taskbarTopMost = $trayTopMost
  trayExHex = $trayExHex
} | ConvertTo-Json -Compress)
`.trim();

  const parsed = runGuardJson({ op: "unocclude", hwnd: target, restoreIfMinimized }, psBody, timeoutMs);
  if (!parsed || typeof parsed !== "object") {
    return {
      ok: false,
      reason: "probe_failed",
      hwnd: target,
      overlaysHidden: 0,
      taskbarRestored: false,
      taskbarTopMost: false,
    };
  }
  return parsed;
}

/**
 * Hide any visible Cua.AgentCursorOverlay windows, heal Shell_TrayWnd WS_EX_TOPMOST if stripped,
 * and restore foreground focus to prevFgHwnd when it remains a valid visible non-minimized window.
 */
export function restoreForegroundAndHealTraySync(prevFgHwnd = 0, opts = {}) {
  const prev = normalizeHwnd(prevFgHwnd);
  const restoreCursor =
    Boolean(opts?.restoreCursor) &&
    Number.isFinite(Number(opts?.prevCursorX)) &&
    Number.isFinite(Number(opts?.prevCursorY));
  const prevCursorX = restoreCursor ? Math.trunc(Number(opts.prevCursorX)) : 0;
  const prevCursorY = restoreCursor ? Math.trunc(Number(opts.prevCursorY)) : 0;
  const fallback = {
    ok: false,
    prevFgHwnd: prev,
    restored: false,
    cursorRestored: false,
    overlaysHidden: 0,
    taskbarRestored: false,
    taskbarTopMost: false,
    trayExHex: "0x0",
  };
  if (process.platform !== "win32") return fallback;

  const psBody = `
$ovHidden = 0
$ov = [IntPtr]::Zero
while (($ov = [CuaFastWin32Guard]::FindWindowEx([IntPtr]::Zero, $ov, "Cua.AgentCursorOverlay", $null)) -ne [IntPtr]::Zero) {
  if ([CuaFastWin32Guard]::IsWindowVisible($ov)) {
    [void][CuaFastWin32Guard]::ShowWindow($ov, 0)
    $ovHidden++
  }
}
if (${restoreCursor ? "$true" : "$false"}) {
  [void][CuaFastWin32Guard]::SetCursorPos(${prevCursorX}, ${prevCursorY})
}
$restored = $false
$prev = [IntPtr]${prev}
if (${prev} -gt 0 -and [CuaFastWin32Guard]::IsWindow($prev) -and [CuaFastWin32Guard]::IsWindowVisible($prev) -and -not [CuaFastWin32Guard]::IsIconic($prev)) {
  $restored = Invoke-ForceForeground $prev
  Start-Sleep -Milliseconds 60
}
$cursorRestored = $false
if (${restoreCursor ? "$true" : "$false"}) {
  $cursorRestored = [CuaFastWin32Guard]::SetCursorPos(${prevCursorX}, ${prevCursorY})
}
$tr = [CuaFastWin32Guard]::FindWindowEx([IntPtr]::Zero, [IntPtr]::Zero, "Shell_TrayWnd", $null)
$trayRestored = $false
$trayTopMost = $false
$trayExHex = "0x0"
if ($tr -ne [IntPtr]::Zero) {
  $ex = [CuaFastWin32Guard]::GetWindowLong($tr, -20)
  if (($ex -band 0x8) -eq 0) {
    [void][CuaFastWin32Guard]::SetWindowPos($tr, [IntPtr](-1), 0, 0, 0, 0, 0x0053)
    $trayRestored = $true
    $ex = [CuaFastWin32Guard]::GetWindowLong($tr, -20)
  }
  $trayTopMost = (($ex -band 0x8) -ne 0)
  $trayExHex = "0x" + ([uint32]$ex).ToString("x")
}
Write-Output (@{
  ok = $true
  prevFgHwnd = [long]${prev}
  restored = $restored
  cursorRestored = $cursorRestored
  nowFg = [CuaFastWin32Guard]::GetForegroundWindow().ToInt64()
  overlaysHidden = $ovHidden
  taskbarRestored = $trayRestored
  taskbarTopMost = $trayTopMost
  trayExHex = $trayExHex
} | ConvertTo-Json -Compress)
`.trim();

  const parsed = runGuardJson(
    {
      op: "restore",
      prevFgHwnd: prev,
      restoreCursor,
      prevCursorX,
      prevCursorY,
    },
    psBody,
  );
  if (!parsed || typeof parsed !== "object") return fallback;
  return parsed;
}
