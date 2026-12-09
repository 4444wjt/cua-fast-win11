# cua-fast-win11

Built for **Google Antigravity** on **Windows 11** (and compatible with standard Windows 11 MCP clients): dual-engine browser & UIA MCP combining a silent MV3 extension (**Engine A**: 0 popups, 0 focus steal) with `cua-driver --no-overlay` native UIA (**Engine B**), 1-call `run_browser_pipeline`, Top-6 eager schema dieting, and `>8.5 KB` spill protection.

**English** | [简体中文](./README.zh-CN.md) | [Speedup Benchmarks](#speedup-benchmarks-windows-11-measured) | [QA Spec](./docs/TEST_SPECIFICATION.md) | [Fast-Click Skill](./skills/fast-web-ui-click/SKILL.md) | [Changelog](./CHANGELOG.md)

## Repository Index

| Path | Role |
|---|---|
| [`install.ps1`](./install.ps1) | Windows 11 PowerShell installer & MCP config generator |
| [`mcp_config.template.json`](./mcp_config.template.json) · [`plugin.json`](./plugin.json) | Google Antigravity plugin manifest (`6` eager + `58` lazy tools) & MCP template (`--no-overlay --grant existing-profile`) |
| [`rules/AGENTS.md`](./rules/AGENTS.md) | Windows 11 Antigravity dual-engine routing, spill hygiene & CDP zero-popup guard rules |
| [`src/mcp-spill-proxy.mjs`](./src/mcp-spill-proxy.mjs) | Dual-engine router (`run_browser_pipeline`), Top-6 eager schema dieting, `>8.5 KB` spill proxy |
| [`src/bg-bridge-hub.mjs`](./src/bg-bridge-hub.mjs) | Authenticated `127.0.0.1:17321` HTTP + RFC-6455 WS hub (multi-browser/profile `browser` + `tabId` failover, `/api/reload`) |
| [`src/win32-guard.mjs`](./src/win32-guard.mjs) | Win32 `AttachThreadInput` unocclusion, exact `HWND` focus restore, `Shell_TrayWnd` `0x88` guard |
| [`src/contracts.mjs`](./src/contracts.mjs) | 11-verb `STEP_ACTIONS` schema & `%LOCALAPPDATA%` secret management |
| [`extension/`](./extension/manifest.json) | Silent MV3 bridge (**Engine A**): `0-popup` DOM pipeline, `read_fields`, Combobox/OAuth resolution, `reload_extension` |
| [`skills/fast-web-ui-click/`](./skills/fast-web-ui-click/SKILL.md) | Antigravity Skill, `isPureIcon` / `exactOut` resolver, script linter, and 1-call codegen (`fast_click_helper.mjs`) |
| [`docs/TEST_SPECIFICATION.md`](./docs/TEST_SPECIFICATION.md) | 4-tier QA pyramid, 5 Win11 invariants (`INV-*`), and sanitized 18-bug regression ledger |
| [`tests/`](./tests/run_suite.mjs) | 40-case L1–L3 QA runner (`run_suite.mjs --json`) & interactive desktop E2E (`live_win11_e2e.mjs`) |
| [`bench/`](./bench/spa-portal.html) | Deterministic `127.0.0.1:18924` SPA benchmark portal & verified JSON telemetry |
| [`scripts/`](./scripts/setup-extension.mjs) | Loopback secret setup (`setup-extension.mjs`), standalone hub (`run-bridge-hub.mjs`), and privacy/Win11 audit (`sanitize_audit.mjs`) |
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

- **11 Pipeline Verbs**: `open_url` (`newTab`), `switch_tab`, `click` (`rolePrefer`, `allowMultiple`), `type` (`pressEnter`), `press_key`, `wait_text`, `read_text`, `read_fields`, `sleep`, `close_tab` (`urlPattern`), `native_uia`. Optional `browser` (`"chrome"` | `"edge"`) + `tabId` route deterministically across multiple browsers and Chrome profiles.
- **Popup Boundary**:
  - **Engine A (`mode="extension"` / default `auto` on `http(s)://`)**: **0 popups, 0 focus steal** (runs with browser minimized or occluded; avoids Chrome 144+ CDP `--autoConnect` approval modals).
  - **Engine B (`mode="uia"` or fallback on `<input type="file">`, `edge://`, `chrome://`)**: brief Win32 unocclusion only when UIA/OS dialog access is required, restoring exact caller `HWND` focus and taskbar topmost (`0x88`).

## Architecture

```mermaid
flowchart LR
  Agent["Google Antigravity / MCP Host"] --> Proxy["mcp-spill-proxy.mjs (>8.5 KB spill + router)"]
  Proxy -->|"http(s):// DOM (0 popup)"| EngineA["Engine A: Silent MV3 Bridge (127.0.0.1:17321)"]
  Proxy -->|"OS dialogs / mode='uia'"| EngineB["Engine B: cua-driver (--no-overlay + Focus Restore + 0x88)"]
```

## Speedup Benchmarks (Windows 11 Measured)

Measured end-to-end on Windows 11 ([VERIFIED_DUAL_ENGINE_E2E.json](./bench/VERIFIED_DUAL_ENGINE_E2E.json), Engine B `fastExt`, and live Edge profile qualification):

| Approach | Controlled SPA | Signed-In Personal Browser | Popups / Focus | Measured Speedup |
|---|---|---|---|---|
| **Built-in CDP Browser Agent** | `212.64 s` timeout (blocked by remote-debug prompt) | Inapplicable (no CDP port) | Blocked modal | Baseline fails |
| **Multi-Turn Playwright / Raw UIA** | `105.94 s` (`42.01 s` page ops, 8 calls) | `194.03 s` blocked (`@click` + Win11 Lock) | Steals focus / stalled | Baseline (`1×`) |
| **Multi-Turn UIA Subagent (`v2`)** | `249.11 s` outer (`12.31 s` inner) | `186.86 s` outer (`6.89 s` inner) | Multiple reads / unocclude | High LLM overhead |
| **`cua-fast-win11` Engine B (1-Call `fastExt`)** | `20.21 s` outer / **`10.14 s`** stdio (`504 B` script) | `41.11 s` outer / **`3.09 s`** inner (`133 ms` read) | Brief unocclude -> exact `HWND` restore (`0x88`) | **`12.3×`** vs v2 (`5.4×` vs Playwright ops) |
| **`cua-fast-win11` Engine A (Silent MV3, Minimized)** | **`0.51 s`** (`510 ms` inner / `514 ms` outer, 8 steps) | **`0.98 s`** Bing search / **`3.80 s`** SPA console | **0 popups, 0 focus steal** | **`20×`** vs UIA · **`49×`** vs v2 · **`82×–206×`** vs Playwright |

Why this speedup holds inside **Google Antigravity**:
- **1-call collapse**: Merges 8–12 LLM round-trips and per-call reviews into a single `run_browser_pipeline` RPC (`Top-6` eager schemas stay at `8,678 B`, keeping `64` tools available without bloating KV cache).
- **Zero-screenshot DOM pipeline**: Engine A executes click, type, wait, read, and tab cleanup in browser background memory; Engine B activates only for OS file dialogs or `mode="uia"`.
- **`>8.5 KB` spill hygiene**: Oversized UIA trees spill losslessly to disk for Antigravity's `0 ms` built-in `read_file` slicing.

## Verification & License

```powershell
npm test           # 40-case L1-L3 QA suite (fast_click_helper, bridge hub, router/spill, sanitize)
npm run test:json  # Machine-readable JSON QA report
npm run test:e2e   # Interactive Windows 11 desktop & Chromium E2E
npm run hub        # Start standalone 127.0.0.1:17321 persistent MV3 bridge daemon
npm run bench:server # Start deterministic SPA portal on http://127.0.0.1:18924/
npm run audit      # Privacy, zero-binary, and Windows 11-only compliance check
```

[MIT](./LICENSE)
