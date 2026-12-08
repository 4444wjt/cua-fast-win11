param(
  [long]$Hwnd = 0,
  [switch]$RestoreIfMinimized,
  [long]$RestoreHwnd = 0,
  [int]$RestoreDelayMs = 0
)

$sig = @'
using System;
using System.Runtime.InteropServices;
public static class FastClickWin32FgV2 {
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern IntPtr FindWindowEx(IntPtr hParent, IntPtr hAfter, string lpszClass, string lpszWindow);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hAfter, int x, int y, int cx, int cy, uint flags);
}
'@
if (-not ("FastClickWin32FgV2" -as [type])) {
  Add-Type -TypeDefinition $sig -ErrorAction Stop
}

$wasMinimized = $false
$fgOk = $false
$isForeground = $false

if ($Hwnd -gt 0) {
  $h = [IntPtr]$Hwnd
  if (-not [FastClickWin32FgV2]::IsWindow($h)) {
    Write-Output (@{ ok = $false; reason = "invalid_hwnd"; hwnd = $Hwnd } | ConvertTo-Json -Compress)
    exit 1
  }

  $wasMinimized = [FastClickWin32FgV2]::IsIconic($h)
  if ($wasMinimized) {
    if (-not $RestoreIfMinimized) {
      Write-Output (@{ ok = $false; reason = "window_minimized"; hwnd = $Hwnd; wasMinimized = $true } | ConvertTo-Json -Compress)
      exit 0
    }
    [void][FastClickWin32FgV2]::ShowWindow($h, 9) # SW_RESTORE
  }

  $fgOk = [FastClickWin32FgV2]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 60
  if ([FastClickWin32FgV2]::GetForegroundWindow().ToInt64() -ne $Hwnd) {
    [FastClickWin32FgV2]::SwitchToThisWindow($h, $false)
    $fgOk = [FastClickWin32FgV2]::SetForegroundWindow($h)
    Start-Sleep -Milliseconds 120
  }
  $isForeground = ([FastClickWin32FgV2]::GetForegroundWindow().ToInt64() -eq $Hwnd)
}

$restoredOk = $false
if ($RestoreHwnd -gt 0) {
  if ($RestoreDelayMs -gt 0) {
    Start-Sleep -Milliseconds ([Math]::Min($RestoreDelayMs, 5000))
  }
  $rh = [IntPtr]$RestoreHwnd
  if ([FastClickWin32FgV2]::IsWindow($rh) -and [FastClickWin32FgV2]::IsWindowVisible($rh) -and -not [FastClickWin32FgV2]::IsIconic($rh)) {
    if ([FastClickWin32FgV2]::GetForegroundWindow().ToInt64() -ne $RestoreHwnd) {
      [void][FastClickWin32FgV2]::SetForegroundWindow($rh)
      Start-Sleep -Milliseconds 50
      if ([FastClickWin32FgV2]::GetForegroundWindow().ToInt64() -ne $RestoreHwnd) {
        [FastClickWin32FgV2]::SwitchToThisWindow($rh, $false)
        [void][FastClickWin32FgV2]::SetForegroundWindow($rh)
        Start-Sleep -Milliseconds 60
      }
    }
    $restoredOk = ([FastClickWin32FgV2]::GetForegroundWindow().ToInt64() -eq $RestoreHwnd)
  }
}

$nowFg = [FastClickWin32FgV2]::GetForegroundWindow().ToInt64()

# Prevent fullscreen Cua.AgentCursorOverlay from demoting Windows 11 taskbar (Shell_TrayWnd WS_EX_TOPMOST)
$ovHidden = 0
$ov = [IntPtr]::Zero
while (($ov = [FastClickWin32FgV2]::FindWindowEx([IntPtr]::Zero, $ov, "Cua.AgentCursorOverlay", $null)) -ne [IntPtr]::Zero) {
  if ([FastClickWin32FgV2]::IsWindowVisible($ov)) {
    [void][FastClickWin32FgV2]::ShowWindow($ov, 0) # SW_HIDE
    $ovHidden++
  }
}

$tray = [FastClickWin32FgV2]::FindWindowEx([IntPtr]::Zero, [IntPtr]::Zero, "Shell_TrayWnd", $null)
$trayRestored = $false
$trayTopMost = $false
$trayExHex = "0x0"
if ($tray -ne [IntPtr]::Zero) {
  $ex = [FastClickWin32FgV2]::GetWindowLong($tray, -20)
  if (($ex -band 0x8) -eq 0) {
    [void][FastClickWin32FgV2]::SetWindowPos($tray, [IntPtr](-1), 0, 0, 0, 0, 0x0053) # HWND_TOPMOST | NOMOVE | NOSIZE | NOACTIVATE | SHOWWINDOW
    $trayRestored = $true
    $ex = [FastClickWin32FgV2]::GetWindowLong($tray, -20)
  }
  $trayTopMost = (($ex -band 0x8) -ne 0)
  $trayExHex = "0x" + ([uint32]$ex).ToString("x")
}

$overallOk = if ($Hwnd -gt 0 -and $RestoreHwnd -gt 0) { $restoredOk } elseif ($Hwnd -gt 0) { $isForeground } else { $true }

Write-Output (@{
  ok = $overallOk
  hwnd = $Hwnd
  setForegroundOk = $fgOk
  nowFg = $nowFg
  isForeground = $isForeground
  wasMinimized = $wasMinimized
  restoredHwnd = $RestoreHwnd
  restoredOk = $restoredOk
  overlaysHidden = $ovHidden
  taskbarRestored = $trayRestored
  taskbarTopMost = $trayTopMost
  trayExHex = $trayExHex
} | ConvertTo-Json -Compress)
