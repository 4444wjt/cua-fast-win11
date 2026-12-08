# Changelog

All notable changes to `cua-fast-win11` are documented in this file.

## [1.0.3] - 2026-12-08

### Added
- 4-tier automated QA framework (`tests/run_suite.mjs`, `39` L1–L3 cases with `--json`) and formal specification (`docs/TEST_SPECIFICATION.md`).
- GitHub Actions Windows 11 CI workflow (`.github/workflows/ci.yml`, `windows-latest`, Node.js 20 & 22).
- `press_key`, `pressEnter`, `newTab` fast-create, and `close_tab(urlPattern)` pipeline actions.
- Silent WebSocket extension reload RPC (`reload_extension` -> `chrome.runtime.reload()`).
- Top-indexed concise English primary `README.md`, 1:1 `README.zh-CN.md`, `CONTRIBUTING.md`, `SECURITY.md`, and `.gitattributes`.

### Fixed
- `wakeTabIfNeeded` + `withTimeout` preventing inactive Chromium/Edge Sleeping Tabs from stalling `chrome.scripting.executeScript`.
- Transient 3-attempt frame-swap retry in `runInTab` for `Frame with ID 0 was removed.` races after tab reload.
- `AttachThreadInput` + `HWND_TOPMOST -> HWND_NOTOPMOST` unocclusion and post-restore `Shell_TrayWnd` `WS_EX_TOPMOST` (`0x88`) verification in `src/win32-guard.mjs`.
- `ephemeralTabIds` cleanup preventing temporary background tab leaks on mid-pipeline errors, plus 450 ms DOM-interactive `open_url` probing.
- Dynamic `computePipelineTimeoutMs`, `preferredApp` fallback browser matching, and disabling UIA focus steal on `bridge_timeout`.
- Recognition of `actions=[toggle,expand]` controls alongside static `Text` label suppression in `fast_click_helper.mjs` & `mcp-spill-proxy.mjs`.

## [1.0.0] - 2026-12-08

### Added
- Initial Windows 11 dual-engine MCP architecture combining silent Manifest V3 **Engine A** (`extension/`, `src/bg-bridge-hub.mjs`) with `cua-driver --no-overlay` native UIA **Engine B** (`src/mcp-spill-proxy.mjs`, `src/win32-guard.mjs`).
- Bidirectional pure-icon + sibling text pairing (`isPureIcon`), exact label collapse (`exactOut`), Top-6 eager schema dieting, and `>8.5 KB` spill-to-disk protection.
- Deterministic SPA benchmark portal (`bench/spa-portal.html`, `bench/portal_server.mjs`) and verified live Windows 11 telemetry (`bench/VERIFIED_DUAL_ENGINE_E2E.json`).
