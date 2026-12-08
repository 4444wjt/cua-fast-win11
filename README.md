# cua-fast-win11

> **Windows 11 Only** — Dual-engine browser and UI Automation (UIA) MCP stack combining a silent Manifest V3 browser extension (**Engine A**) with `cua-driver` Rust native UIA (**Engine B**), 1-call `runPipeline` execution, and `>8.5 KB` spill-to-disk protection.

[简体中文说明 (README.zh-CN.md)](./README.zh-CN.md)

## Why Existing Approaches Hit a 3-Way Trade-Off on Windows 11

Automating live authenticated web workflows and native desktop dialogs on Windows 11 forces existing tools into an uncomfortable trade-off:

| Approach | Strength | Windows 11 Bottleneck |
|---|---|---|
| **CDP / Playwright relaunch** | Direct DOM control | Requires restarting Chrome/Edge with remote debugging flags, breaks existing signed-in browser profiles, and leaves WebDriver signals exposed |
| **Extension-only MCPs** | Works in signed-in tabs | Interactive popups disrupt flows; lacks 1-call multi-step `runPipeline`, `>8.5 KB` output spill protection, and cannot drive native Windows 11 OS dialogs (`<input type="file">` pickers, WinUI 3 / Explorer) |
| **Pure UIA / Screenshot loops** | Handles desktop + OS modals | Multi-turn screenshot round-trips inflate latency; `WindowOcclusionTrackerWin` blanks occluded Chrome swapchains; split icon+text navbar links miss; HTML `<input>` rejects UIA `ValuePattern`; fullscreen cursor overlays demote the Windows 11 taskbar (`Shell_TrayWnd` `WS_EX_TOPMOST` dropping from `0x88` to `0x80`) |

`cua-fast-win11` eliminates this trade-off by routing DOM interactions through a silent `127.0.0.1` MV3 bridge while keeping `cua-driver` ready for occlusion recovery, native OS file dialogs, and desktop UIA fallback.

## Architecture

```mermaid
flowchart LR
  Agent["MCP Client / Agent"] --> Proxy["mcp-spill-proxy.mjs (>8.5 KB spill + router)"]
  Proxy --> EngineA["Engine A: Silent MV3 Extension (127.0.0.1 bridge, 0 popup)"]
  Proxy --> EngineB["Engine B: cua-driver (--no-overlay + Background-First + Focus-Restore + Shell_TrayWnd 0x88)"]
  EngineA <-->|"Auto handoff (native OS dialogs / occluded DOM)"| EngineB
```

### Key Windows 11 Protections

- **Silent Engine A (`extension/` + `src/bg-bridge-hub.mjs`)**: Connects over loopback `127.0.0.1` authenticated by a per-user secret generated outside git (`%LOCALAPPDATA%\cua-fast-win11\bridge-secret.json` synced to gitignored `extension/bridge-config.json`), executing DOM queries, tab switches, controlled input edits, and `runPipeline` chains with zero extension popups.
- **Engine B (`cua-driver --no-overlay`) + Taskbar Preservation**: Launches `cua-driver` with `--no-overlay`, prioritizes `SetForegroundWindow` before `SwitchToThisWindow(..., false)` during unocclusion, hides stray `Cua.AgentCursorOverlay` windows, and verifies/restores `Shell_TrayWnd` `WS_EX_TOPMOST` (`0x88`) so the Windows 11 taskbar never disappears beneath maximized browser windows.
- **Bidirectional Pure-Icon Resolution & Exact-Match Collapse**: Pairs split pure-icon links (`Hyperlink`/`Button` with SVG/empty label) with adjacent labeled siblings via `isPureIcon`, enforces exact label collapse (`exactOut`) to defeat prose substring traps, and isolates sibling `.course-card` items next to `<input>` search fields.
- **Response Spill Protection (`>8.5 KB`)**: Large accessibility trees or DOM payloads spill losslessly to `%LOCALAPPDATA%\cua-driver\spills\` while returning a compact summary and exact file path for targeted range reads.

## Prerequisites (Windows 11)

- **OS**: Windows 11
- **Runtime**: Node.js `>= 20.0.0`
- **Browser**: Google Chrome or Microsoft Edge (MV3 unpacked extension support)
- **Native Engine B**: `cua-driver.exe` at `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe`

## Quick Installation

Run the PowerShell installer from the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

What `install.ps1` performs:
1. Verifies `node -v` is `>= 20.0.0`.
2. Checks for `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe` and, when confirmed, installs it with `-NoAutoStart -NoConnect -NoTest` followed by `cua-driver telemetry disable` (pass `-SkipCuaInstall` to skip).
3. Runs `npm run setup` (`node scripts/setup-extension.mjs`) to generate the local bridge secret and `extension/bridge-config.json`.
4. Prints instructions to load `extension\` via **Developer mode -> Load unpacked** in `chrome://extensions` or `edge://extensions`.
5. Outputs ready-to-paste MCP server snippets for Antigravity, Claude Code / Claude Desktop, Cursor, and Codex CLI.

Manual setup & template:
- Run `npm run setup` directly if you already have `cua-driver.exe`.
- Use [mcp_config.template.json](./mcp_config.template.json) (replace `<PATH_TO_REPO>` with your repository path; add `"--grant", "existing-profile"` to `args` when authorizing Engine B UIA access to already signed-in Chrome/Edge profiles) or [plugin.json](./plugin.json) for Antigravity plugin packaging.

## Verification & Deterministic Benchmark Portal

### 1. Automated Verification Suite (4-Tier QA Matrix)

```powershell
npm test
npm run test:json
npm run test:e2e
```

Runs [tests/run_suite.mjs](./tests/run_suite.mjs) across **39 automated L1-L3 cases** (plus L4 live Windows 11 desktop verification in `tests/live_win11_e2e.mjs`). See [docs/TEST_SPECIFICATION.md](./docs/TEST_SPECIFICATION.md) for the complete 4-tier pyramid, 5 Windows 11 invariants (`INV-MIN`, `INV-FOC`, `INV-TRAY`, `INV-OVL`, `INV-CLEAN`), Engine A vs Engine B popup-boundary matrix, and sanitized 14-bug regression ledger:
- **L1 (`TC-L1-01`..`TC-L1-23`)**: `skills/fast-web-ui-click/scripts/fast_click_helper.mjs --self-test` (target resolver, `isPureIcon`, toggle/expand clickability, `exactOut`, linter, and pipeline codegen)
- **L2 (`TC-L2-01`..`TC-L2-08`)**: `tests/test_bridge_hub.mjs`, loopback `127.0.0.1:17321` security, MV3 zero-banner & dormant SW lifecycle, and Win32 focus/tray guards
- **L3 (`TC-L3-01`..`TC-L3-08`)**: `tests/test_proxy_router.mjs`, eager schema budget, `>8.5 KB` spill proxy, config parity, portal identity, and `scripts/sanitize_audit.mjs` (Windows 11-only compliance)

**Execution Popup Boundary**: **Engine A** (`mode="extension"`, or default `auto` on `http(s)://` tabs) operates silently in background memory with **0 popups and 0 focus steal**, including while minimized; **Engine B** (`mode="uia"` or fallback on `<input type="file">`, `edge://`, `chrome://`) performs brief foreground unocclusion only when Win32/UIA access is required and immediately restores exact caller focus + taskbar `WS_EX_TOPMOST`.

### 2. Deterministic SPA Stress Portal

```powershell
npm run bench:server
```

Starts [bench/portal_server.mjs](./bench/portal_server.mjs) on `http://127.0.0.1:18924/` serving [bench/spa-portal.html](./bench/spa-portal.html) (`GET /health` returns `{"ok":true,"title":"cua-fast-win11 Benchmark Portal"}`).

The benchmark portal exercises four deterministic Windows 11 automation edge cases:
1. **Prose Trap + Split Pure-Icon Entry**: Hero prose contains `"请点击右上角「进入学堂」进入课程工作台"` while the header `.nav-entry` splits `#entryIcon` (pure SVG, zero text) and `#entryText` (`进入学堂`) on `#/workspace`.
2. **ARIA Workspace Tabs**: `我教的课` and `我听的课` (`role="tab"`, `aria-selected`).
3. **Controlled Input Adjacent to Group Cards**: `<input class="search-box">` directly adjacent to `.course-card` (`role="listitem"`) elements (`面向对象程序设计（Java）`, etc.), validating `isPureIcon` sibling isolation.
4. **Course Detail + Native File Dialog Handoff**: Navigating to `#/course/java-101` and switching to `教学日志` reveals `主讲教师：张教授`, `最新进度：第 12 周 · 接口与多态`, and `<input id="homeworkFile" type="file" aria-label="上传实验报告" />` for deterministic Engine A to Engine B native Windows 11 file dialog handoff testing.

### 3. Verified Windows 11 Live E2E Metrics (`bench/VERIFIED_DUAL_ENGINE_E2E.json`)

Measured on Windows 11 interactive desktop (`node tests/live_win11_e2e.mjs`) with the Chromium window minimized in the taskbar (`SW_MINIMIZE`) before running Engine A:

| Metric / Stage | Observed Result |
|---|---|
| **Schema Diet (`tools/list`)** | `64` tools total, top-6 eager schemas (`run_browser_pipeline` first) = `8,678 B` |
| **Engine A (Minimized MV3 1-Call, 8 steps)** | `514 ms` outer / `510 ms` inner, `remainedMinimized: true`, `focusStolen: false`, `trayExHex: "0x88"`, `overlayCount: 0` |
| **Hybrid Boundary (`<input type="file">`)** | Stops immediately with `fallbackToUia: true`, `reason: "file_dialog_requires_uia"`, `remainedMinimized: true` |
| **Engine B (Win11 UIA Fallback, 3 steps)** | `uia-background-first` (`1,406 ms` inner / `2,597 ms` outer, click via `background`), `focusRestoredExact: true`, `trayExHex: "0x88"`, `overlayCount: 0` |

## License

[MIT](./LICENSE)
