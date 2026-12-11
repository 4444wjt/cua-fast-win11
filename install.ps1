[CmdletBinding()]
param(
  [switch]$SkipCuaInstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$ExtensionDir = Join-Path $RepoRoot "extension"
$SetupScript = Join-Path $RepoRoot "scripts\setup-extension.mjs"
$ProxyScriptWin = Join-Path $RepoRoot "src\mcp-spill-proxy.mjs"
$ProxyScriptPosix = $ProxyScriptWin -replace "\\", "/"
$CuaExe = Join-Path $env:LOCALAPPDATA "Programs\Cua\cua-driver\bin\cua-driver.exe"

Write-Host "=== cua-fast-win11 Windows 11 Setup ===" -ForegroundColor Cyan

# 1. Verify Node.js >= 20.0.0
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error "Node.js (>= 20.0.0) was not found in PATH. Install Node.js 20+ for Windows 11 first."
  exit 1
}
$nodeVerRaw = (& node -v).Trim()
if ($nodeVerRaw -notmatch "^v?(\d+)\.") {
  Write-Error "Unable to parse Node.js version: $nodeVerRaw"
  exit 1
}
$nodeMajor = [int]$Matches[1]
if ($nodeMajor -lt 20) {
  Write-Error "Node.js >= 20.0.0 is required, found $nodeVerRaw."
  exit 1
}
Write-Host "[OK] Node.js $nodeVerRaw detected." -ForegroundColor Green

# 2. Check or install Engine B (cua-driver.exe)
if (Test-Path $CuaExe) {
  Write-Host "[OK] Engine B found: $CuaExe" -ForegroundColor Green
} elseif ($SkipCuaInstall) {
  Write-Host "[WARN] Engine B not found at $CuaExe (-SkipCuaInstall specified)." -ForegroundColor Yellow
} else {
  Write-Host "[INFO] Engine B (cua-driver.exe) not found at $CuaExe" -ForegroundColor Yellow
  $shouldInstall = $false
  if ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
    $answer = Read-Host "Install cua-driver silently (-NoAutoStart -NoConnect -NoTest) and disable telemetry? [Y/n]"
    if ([string]::IsNullOrWhiteSpace($answer) -or $answer.Trim().ToLowerInvariant() -in @("y", "yes")) {
      $shouldInstall = $true
    }
  } else {
    Write-Host "[INFO] Non-interactive shell detected; run manually if needed:" -ForegroundColor Yellow
    Write-Host "  irm https://cua.ai/driver/install.ps1 | iex (pass -NoAutoStart -NoConnect -NoTest) && cua-driver telemetry disable"
  }

  if ($shouldInstall) {
    Write-Host "[INFO] Installing cua-driver with -NoAutoStart -NoConnect -NoTest..." -ForegroundColor Cyan
    $installerCode = Invoke-RestMethod -Uri "https://cua.ai/driver/install.ps1" -UseBasicParsing
    & ([scriptblock]::Create($installerCode)) -NoAutoStart -NoConnect -NoTest
    if (Test-Path $CuaExe) {
      Write-Host "[INFO] Disabling cua-driver telemetry..." -ForegroundColor Cyan
      & $CuaExe telemetry disable | Out-Null
      Write-Host "[OK] cua-driver installed and telemetry disabled." -ForegroundColor Green
    } else {
      Write-Warning "cua-driver installer finished, but $CuaExe was not found at expected path."
    }
  }
}

# 3. Generate local bridge secret and extension/bridge-config.json
if (-not (Test-Path $SetupScript)) {
  Write-Error "Setup script not found: $SetupScript"
  exit 1
}
Write-Host "[INFO] Running extension bridge setup..." -ForegroundColor Cyan
& node $SetupScript
if ($LASTEXITCODE -ne 0) {
  Write-Error "scripts/setup-extension.mjs failed with exit code $LASTEXITCODE."
  exit $LASTEXITCODE
}
Write-Host "[OK] Extension bridge configuration initialized." -ForegroundColor Green

# 4. Print MV3 unpacked extension instructions
Write-Host ""
Write-Host "=== Next Step: Load Silent MV3 Extension (Engine A) ===" -ForegroundColor Cyan
Write-Host "1. Open Chrome (chrome://extensions) or Microsoft Edge (edge://extensions)."
Write-Host "2. Enable 'Developer mode' in the top-right corner."
Write-Host "3. Click 'Load unpacked' and select:"
Write-Host "   $ExtensionDir" -ForegroundColor White

# 5. Print ready-to-paste MCP client configs
Write-Host ""
Write-Host "=== Ready-to-Paste MCP Client Configs ===" -ForegroundColor Cyan

Write-Host "`n[Antigravity mcp_config.json]" -ForegroundColor Yellow
@"
{
  "mcpServers": {
    "cua-fast-win11": {
      "command": "node",
      "args": [
        "$ProxyScriptPosix",
        "--lazy-child",
        "--no-overlay",
        "--grant",
        "existing-profile"
      ],
      "tools": {
        "run_browser_pipeline": { "eager": true },
        "list_windows": { "eager": true },
        "get_window_state": { "eager": true },
        "verify_state": { "eager": true },
        "run_steps": { "eager": true },
        "run_script": { "eager": true }
      }
    }
  }
}
"@ | Write-Host

Write-Host "`n[Claude Code / Claude Desktop / Cursor mcpServers JSON]" -ForegroundColor Yellow
@"
{
  "mcpServers": {
    "cua-fast-win11": {
      "command": "node",
      "args": [
        "$ProxyScriptPosix",
        "--lazy-child",
        "--no-overlay",
        "--grant",
        "existing-profile"
      ]
    }
  }
}
"@ | Write-Host

Write-Host "`n[Codex CLI config.toml]" -ForegroundColor Yellow
@"
[mcp_servers.cua-fast-win11]
command = "node"
args = ["$ProxyScriptPosix", "--compact", "--lazy-child", "--no-overlay", "--grant", "existing-profile"]
"@ | Write-Host
