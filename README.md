# cua-fast-win11

**cua-fast-win11** is a Windows 11 MCP server for **Codex, Google Antigravity, Claude Code, OpenCode, WorkBuddy, and DeepSeek DSH**. Use it when a Codex task needs to navigate a browser, fill a form, or read results while you keep working on the desktop. It batches webpage actions in a connected Chrome or Edge profile and can hand off to Windows UI Automation when a workflow reaches a native window.

**English** | [简体中文](./README.zh-CN.md) | [Client Setup](#quick-start-windows-11) | [Comparison](#comparison-with-established-tools) | [Measured Latency](#measured-latency-on-windows-11) | [QA Spec](./docs/TEST_SPECIFICATION.md) | [Fast-Click Skill](./skills/fast-web-ui-click/SKILL.md) | [Changelog](./CHANGELOG.md)

## What It Solves

- **Too many tool calls for one workflow.** Opening a list, filtering it, opening a result, and reading details can all run in one `run_browser_pipeline` call. The extension finds controls using page labels and roles, so each step can run without a screenshot.
- **Browser automation interrupts your work.** A connected Chrome or Edge profile can run webpage steps and ordinary web uploads in the background. Use `tabId` when you need to target a specific connected tab. Use `mode="extension"` when the workflow must stay on the extension path.
- **A webpage workflow reaches a native window.** The same MCP server can continue through Windows UI Automation. It tries background input first and attempts to restore focus when foreground input is required.
- **Large UI snapshots consume the model’s context.** The compact mode limits the initial tool schema, and non-image responses exceeding 8,500 bytes can be saved locally for targeted reading.

## Comparison With Established Tools

| Tool | Where it fits |
|---|---|
| Playwright MCP | Broad browser automation and testing with structured accessibility snapshots. Its extension can attach to an existing browser session and supports background operation. |
| pywinauto | Python scripts and tests for Windows desktop controls, with Win32 and UI Automation backends. |
| cua-fast-win11 | Windows 11 agent workflows that batch several webpage actions in a connected browser profile and can proceed to native Windows UI through the same MCP server. |

[Playwright MCP](https://github.com/microsoft/playwright-mcp) · [Playwright browser extension](https://github.com/microsoft/playwright/blob/main/packages/extension/README.md) · [pywinauto](https://github.com/pywinauto/pywinauto)

## Repository Index

| Path | Role |
|---|---|
| [`install.ps1`](./install.ps1) | Windows 11 PowerShell installer & MCP config generator |
| [`mcp_config.template.json`](./mcp_config.template.json) · [`plugin.json`](./plugin.json) | Google Antigravity plugin manifest (`6` eager + `58` lazy tools) & MCP template (`--no-overlay --grant existing-profile`) |
| [`rules/AGENTS.md`](./rules/AGENTS.md) | Windows 11 Antigravity dual-engine routing, spill hygiene & CDP zero-popup guard rules |
| [`src/mcp-spill-proxy.mjs`](./src/mcp-spill-proxy.mjs) | Dual-engine router (`run_browser_pipeline`), `--browser-only` (`625 B`) / `--compact` (`3,429 B`) schema diet, `--lazy-child`, `>8.5 KB` spill proxy |
| [`src/bg-bridge-hub.mjs`](./src/bg-bridge-hub.mjs) | Authenticated `127.0.0.1:17321` HTTP + RFC-6455 WS hub (multi-browser/profile `browser` + `tabId` failover, `4 MB` `/api/staged-file`, `/api/reload`) |
| [`src/win32-guard.mjs`](./src/win32-guard.mjs) · [`src/win32-guard.cs`](./src/win32-guard.cs) | Persistent C# 5.0 named-pipe Win32 guard (`0.26–3.5 ms` warm probe), `AttachThreadInput` unocclusion, `HWND`/cursor restore, `Shell_TrayWnd` `0x88` guard |
| [`src/contracts.mjs`](./src/contracts.mjs) | 12-verb `STEP_ACTIONS` schema (`upload_file` included) & `%LOCALAPPDATA%` secret management |
| [`extension/`](./extension/manifest.json) | Silent MV3 bridge (**Engine A**): `O(N)` DOM indexer, 1-IPC `pageExecBatch`, `upload_file` (`DataTransfer`), `read_fields`, `reload_extension` |
| [`skills/fast-web-ui-click/`](./skills/fast-web-ui-click/SKILL.md) | Antigravity Skill, `isPureIcon` / `exactOut` resolver, script linter, and 1-call codegen (`fast_click_helper.mjs`) |
| [`docs/TEST_SPECIFICATION.md`](./docs/TEST_SPECIFICATION.md) | 4-tier QA pyramid (`43` L1–L3 cases), 5 Win11 invariants (`INV-*`), and sanitized 18-bug regression ledger |
| [`tests/`](./tests/run_suite.mjs) | 43-case L1–L3 QA runner (`run_suite.mjs --json`), seeded invariants & DOM bench (`test_properties_and_bench.mjs`), and live desktop E2E (`live_win11_e2e.mjs`) |
| [`bench/`](./bench/spa-portal.html) | Deterministic `127.0.0.1:18924` SPA benchmark portal & verified JSON telemetry |
| [`scripts/`](./scripts/setup-extension.mjs) | Loopback secret setup (`setup-extension.mjs`), standalone hub (`run-bridge-hub.mjs`), client and shared skill sync (`sync_clients.mjs`), and privacy/Win11 audit (`sanitize_audit.mjs`) |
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
3. **Connect your client.** For Codex, run the commands below from the repository directory. For Antigravity, load the plugin manifest or use the JSON template. Claude Code, OpenCode, WorkBuddy, and DeepSeek DSH can use the same local stdio server through their own MCP configuration.

   ```powershell
   $proxy = (Resolve-Path '.\src\mcp-spill-proxy.mjs').Path
   codex mcp add cua-fast-win11 -- node $proxy --compact --lazy-child --no-overlay
   codex mcp list
   ```

Start a new Codex session after registering the server. If you want the native fallback to attach to an existing signed-in browser profile, add `--grant existing-profile` to the server arguments. The installer also prints a Codex TOML entry and JSON examples. [Codex MCP guide](https://developers.openai.com/codex/mcp) · [Antigravity plugin manifest](./plugin.json) · [MCP configuration template](./mcp_config.template.json)

The fast route requires the extension to be connected in the target browser profile. It has been exercised in Chromium and is designed for Chrome and Edge. Other Chromium-based browsers can behave differently. In an AdsPower SunBrowser check, the extension route was unavailable and the click test used Windows foreground input.

## Usage (`run_browser_pipeline`)

Start the local demo with `npm run bench:server`, then open `http://127.0.0.1:18924/` in the connected browser profile. This pipeline opens the course log and returns its text in one tool call.

```json
{
  "name": "run_browser_pipeline",
  "arguments": {
    "mode": "extension",
    "urlPattern": "127.0.0.1:18924",
    "steps": [
      {"action": "open_url", "url": "http://127.0.0.1:18924/"},
      {"action": "click", "query": "进入学堂"},
      {"action": "click", "query": "我听的课"},
      {"action": "type", "query": "搜索课程", "text": "Java"},
      {"action": "click", "query": "面向对象程序设计（Java）"},
      {"action": "click", "query": "教学日志"},
      {"action": "wait_text", "pattern": "张教授"},
      {"action": "read_text", "key": "logText"}
    ]
  }
}
```

- **12 Pipeline Verbs**: `open_url` (`newTab`), `switch_tab`, `click` (`rolePrefer`, `allowMultiple`), `type` (`pressEnter`), `press_key`, `wait_text`, `read_text`, `read_fields`, `sleep`, `close_tab` (`urlPattern`), `native_uia`, `upload_file` (`query`, `filePath`, `4 MB` chunked local-to-page `DataTransfer`). Mode flags: `--browser-only` (`625 B`, DSH `cua_browser`), `--compact` (`3,429 B`), `--lazy-child` (`0` native child spawns until Engine B UIA is needed). Optional `browser` (`"chrome"` | `"edge"`) + `tabId` route deterministically across multiple browsers and Chrome profiles.
- **Popup Boundary**:
  - **Engine A (`mode="extension"` / default `auto` on `http(s)://`)**: **0 popups, 0 focus steal** (runs with browser minimized or occluded; avoids Chrome 144+ CDP `--autoConnect` approval modals).
  - **Engine B** handles native Windows UI and internal browser pages. Use `mode="uia"` or a `native_uia` step where appropriate. For a standard web file input, use `upload_file`. Opening a native file picker from an ordinary click in `auto` mode requires explicit `allowUiaFallback`.

## Architecture

```mermaid
flowchart LR
  Agent["Codex / Antigravity / other MCP clients"] --> Proxy["mcp-spill-proxy.mjs (>8.5 KB spill + router)"]
  Proxy -->|"http(s):// DOM (0 popup)"| EngineA["Engine A: Silent MV3 Bridge (127.0.0.1:17321)"]
  Proxy -->|"OS dialogs / mode='uia'"| EngineB["Engine B: cua-driver (--no-overlay + Focus Restore + 0x88)"]
```

## Measured Latency on Windows 11

The Windows 11 v2.0.0 release check used an isolated Chromium profile and the local benchmark portal. These figures measure tool execution on that setup.

| Check | Observed result |
|---|---|
| Background webpage pipeline | **167 ms** for 8 steps, including navigation, clicking, typing, waiting, and reading |
| Minimized browser | The browser was minimized before and after the call. The foreground window was the same at both checks. |
| Windows UI Automation fallback | **1,020 ms** for its 3-step check, with foreground focus restored |

The checks exercise different operations. They do not establish relative speed against Playwright or pywinauto. [Windows 11 test result](./bench/VERIFIED_DUAL_ENGINE_E2E.json)

## Verification & License

```powershell
npm test             # 43-case L1-L3 QA suite (resolver, pipe guard, invariants I1-I4, hub, router/spill, sanitize)
npm run test:json    # Machine-readable JSON QA report
npm run test:e2e     # Interactive Windows 11 desktop & Chromium E2E
npm run sync         # Check configured clients and the shared .agents skills directory
npm run hub          # Start standalone 127.0.0.1:17321 persistent MV3 bridge daemon
npm run bench:server # Start deterministic SPA portal on http://127.0.0.1:18924/
npm run audit        # Privacy, zero-binary, and Windows 11-only compliance check
```

[MIT](./LICENSE)
