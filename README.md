# cua-fast-win11

Built for **Google Antigravity** on **Windows 11** (and compatible with standard Windows 11 MCP clients): dual-engine browser & UIA MCP combining a silent MV3 extension (**Engine A**: 0 popups, 0 focus steal) with `cua-driver --no-overlay` native UIA (**Engine B**), 1-call `run_browser_pipeline`, Top-6 eager schema dieting, and `>8.5 KB` spill protection.

**English** | [简体中文](./README.zh-CN.md) | [QA Spec](./docs/TEST_SPECIFICATION.md) | [Fast-Click Skill](./skills/fast-web-ui-click/SKILL.md) | [Changelog](./CHANGELOG.md)

## Repository Index

| Path | Role |
|---|---|
| [`install.ps1`](./install.ps1) | Windows 11 PowerShell installer & MCP config generator |
| [`mcp_config.template.json`](./mcp_config.template.json) · [`plugin.json`](./plugin.json) | Google Antigravity plugin manifest (`6` eager + `58` lazy tools) & MCP template (`--grant existing-profile`) |
| [`src/mcp-spill-proxy.mjs`](./src/mcp-spill-proxy.mjs) | Dual-engine router (`run_browser_pipeline`), Top-6 eager schema (`8,678 B`), `>8.5 KB` spill proxy |
| [`src/bg-bridge-hub.mjs`](./src/bg-bridge-hub.mjs) | Authenticated `127.0.0.1:17321` HTTP + RFC-6455 WS hub (leader/peer auto-promotion) |
| [`src/win32-guard.mjs`](./src/win32-guard.mjs) | Win32 `AttachThreadInput` unocclusion, exact `HWND` focus restore, `Shell_TrayWnd` `0x88` guard |
| [`src/contracts.mjs`](./src/contracts.mjs) | 10-verb `STEP_ACTIONS` schema & `%LOCALAPPDATA%` secret management |
| [`extension/`](./extension/manifest.json) | Silent MV3 bridge (**Engine A**): `0-popup` DOM pipeline, sleeping-tab wakeup, `reload_extension` |
| [`skills/fast-web-ui-click/`](./skills/fast-web-ui-click/SKILL.md) | Antigravity Skill, `isPureIcon` / `exactOut` resolver, script linter, and 1-call codegen (`fast_click_helper.mjs`) |
| [`docs/TEST_SPECIFICATION.md`](./docs/TEST_SPECIFICATION.md) | 4-tier QA pyramid, 5 Win11 invariants (`INV-*`), and sanitized 14-bug regression ledger |
| [`tests/`](./tests/run_suite.mjs) | 39-case L1–L3 QA runner (`run_suite.mjs --json`) & interactive desktop E2E (`live_win11_e2e.mjs`) |
| [`bench/`](./bench/spa-portal.html) | Deterministic `127.0.0.1:18924` SPA benchmark portal & verified JSON telemetry |
| [`scripts/`](./scripts/setup-extension.mjs) | Local bridge secret provisioner (`setup-extension.mjs`) & privacy/Win11 audit (`sanitize_audit.mjs`) |
| [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) | Windows CI matrix (`windows-latest`, Node 20 & 22) |
| [`CHANGELOG.md`](./CHANGELOG.md) · [`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`SECURITY.md`](./SECURITY.md) | SemVer releases, PR gates (`npm test`), and `127.0.0.1` security model |

## Quick Start (Windows 11)

**Requires**: Windows 11, Node.js `>= 20.0.0`, Google Chrome or Microsoft Edge, and `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe`.

1. **Install & generate loopback secret** (`install.ps1` uses `-NoAutoStart -NoConnect -NoTest` for `cua-driver`; pass `-SkipCuaInstall` if already installed):
   ```powershell
   git clone https://github.com/4444wjt/cua-fast-win11.git
   cd cua-fast-win11
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```
2. **Load unpacked extension once**: open `chrome://extensions` or `edge://extensions` -> enable **Developer mode** -> **Load unpacked** -> select the `extension` folder.
3. **Connect to Google Antigravity (or any Windows 11 MCP client)**: load [plugin.json](./plugin.json) or copy [mcp_config.template.json](./mcp_config.template.json) (replace `<PATH_TO_REPO>`; `tools.*.eager: true` preserves Antigravity's KV cache alongside `0 ms` built-in `read_file` range reads on `>8.5 KB` spills; keep `"--grant", "existing-profile"` for Engine B signed-in access).

## Usage (`run_browser_pipeline`)

Run multi-step workflows in a single tool call:

```json
{
  "name": "run_browser_pipeline",
  "arguments": {
    "mode": "auto",
    "steps": [
      { "action": "open_url", "url": "https://example.com/", "newTab": true },
      { "action": "type", "query": "search", "text": "Windows 11 UIA", "pressEnter": true },
      { "action": "wait_text", "pattern": "UI Automation", "timeoutMs": 6000 },
      { "action": "read_text", "key": "summary", "maxChars": 400 },
      { "action": "close_tab" }
    ]
  }
}
```

- **10 Pipeline Verbs**: `open_url` (`newTab`), `switch_tab`, `click` (`rolePrefer`, `allowMultiple`), `type` (`pressEnter`), `press_key`, `wait_text`, `read_text`, `sleep`, `close_tab` (`urlPattern`), `native_uia`.
- **Popup Boundary**:
  - **Engine A (`mode="extension"` / default `auto` on `http(s)://`)**: **0 popups, 0 focus steal** (runs with browser minimized or occluded).
  - **Engine B (`mode="uia"` or fallback on `<input type="file">`, `edge://`, `chrome://`)**: brief Win32 unocclusion only when UIA/OS dialog access is required, restoring exact caller `HWND` focus and taskbar topmost (`0x88`).

## Architecture & Verified Benchmarks

```mermaid
flowchart LR
  Agent["Google Antigravity / MCP Host"] --> Proxy["mcp-spill-proxy.mjs (>8.5 KB spill + router)"]
  Proxy -->|"http(s):// DOM (0 popup)"| EngineA["Engine A: Silent MV3 Bridge (127.0.0.1:17321)"]
  Proxy -->|"OS dialogs / mode='uia'"| EngineB["Engine B: cua-driver (--no-overlay + Focus Restore + 0x88)"]
```

Measured on Windows 11 (`bench/VERIFIED_DUAL_ENGINE_E2E.json` + live Edge qualification):

| Check | Result |
|---|---|
| Schema diet (`tools/list`) | `64` tools, Top-6 eager = `8,678 B` (`run_browser_pipeline` first) |
| Engine A (Minimized 8-step SPA benchmark) | `510 ms` inner / `514 ms` outer, `remainedMinimized: true`, `focusStolen: false` |
| Engine A (Minimized live Edge temp tab search + close) | `977 ms` inner / `979 ms` outer, `focusStolen: false`, `0` leaked tabs |
| Engine B (Occluded browser `mode="uia"` fallback) | `133 ms`–`1,406 ms` inner, `focusRestoredExact: true`, `trayExHex: "0x88"`, `overlayCount: 0` |

## Verification & License

```powershell
npm test           # 39-case L1-L3 QA suite (fast_click_helper, bridge hub, router/spill, sanitize)
npm run test:json  # Machine-readable JSON QA report
npm run test:e2e   # Interactive Windows 11 desktop & Chromium E2E
npm run bench:server # Start deterministic SPA portal on http://127.0.0.1:18924/
npm run audit      # Privacy, zero-binary, and Windows 11-only compliance check
```

[MIT](./LICENSE)
