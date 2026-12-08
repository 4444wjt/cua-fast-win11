import { spawnSync } from "node:child_process";

const PS_TIMEOUT_MS = 4500;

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

function runPowerShellJson(psBody, timeoutMs = PS_TIMEOUT_MS) {
  if (process.platform !== "win32") return null;
  const fullCmd = `${WIN32_PREAMBLE}\n${psBody}`;
  try {
    const res = spawnSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", fullCmd],
      { windowsHide: true, timeout: timeoutMs, encoding: "utf8" },
    );
    if (res.error || !res.stdout) return null;
    const lines = String(res.stdout)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith("{") && lines[i].endsWith("}")) {
        return JSON.parse(lines[i]);
      }
    }
  } catch {}
  return null;
}

function normalizeHwnd(val) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

/**
 * Probe current Win11 foreground window, optional target window, Shell_TrayWnd topmost state,
 * and visible Cua.AgentCursorOverlay count in a single hidden PowerShell call.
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
} | ConvertTo-Json -Compress)
`.trim();

  const parsed = runPowerShellJson(psBody);
  if (!parsed || typeof parsed !== "object") return fallback;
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

  const parsed = runPowerShellJson(psBody, timeoutMs);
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
export function restoreForegroundAndHealTraySync(prevFgHwnd = 0) {
  const prev = normalizeHwnd(prevFgHwnd);
  const fallback = {
    ok: false,
    prevFgHwnd: prev,
    restored: false,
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
$restored = $false
$prev = [IntPtr]${prev}
if (${prev} -gt 0 -and [CuaFastWin32Guard]::IsWindow($prev) -and [CuaFastWin32Guard]::IsWindowVisible($prev) -and -not [CuaFastWin32Guard]::IsIconic($prev)) {
  $restored = Invoke-ForceForeground $prev
  Start-Sleep -Milliseconds 60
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
  nowFg = [CuaFastWin32Guard]::GetForegroundWindow().ToInt64()
  overlaysHidden = $ovHidden
  taskbarRestored = $trayRestored
  taskbarTopMost = $trayTopMost
  trayExHex = $trayExHex
} | ConvertTo-Json -Compress)
`.trim();

  const parsed = runPowerShellJson(psBody, PS_TIMEOUT_MS);
  if (!parsed || typeof parsed !== "object") return fallback;
  return parsed;
}
