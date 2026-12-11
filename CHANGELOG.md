# Changelog

All notable changes to `cua-fast-win11` are documented in this file.

## [2.0.0] - 2026-12-10

### Added
- 12th pipeline verb `upload_file` (`4 MB` chunked `/api/staged-file` -> `DataTransfer` zero-dialog background upload for `0 B..500 MB+` files).
- Single-pass `O(N)` TypedArray DOM/open-ShadowRoot indexer (`buildDomIndex`, `181.9x–209.6x` DOM candidate indexing speedup on 3,000-node trees) and `pageExecBatch` 1-IPC main-frame step fusion with `MessageChannel` zero-clamp `yieldMacrotask()` (`66 ms` median warm 7-step SPA pipeline) and `triggeredDocNav` navigation segmentation.
- Schema & startup diet flags: `--browser-only` (`625 B`, 1-tool strict JSON Schema subset for DSH `cua_browser`), `--compact` (`3,429 B`, Top-6 eager schema), and `--lazy-child` (`0` `cua-driver.exe` spawns until Engine B UIA is invoked).
- Native C# 5.0 persistent Win32 named-pipe guard daemon (`src/win32-guard.cs` -> `%LOCALAPPDATA%\cua-fast-win11\bin\cua-win32-guard-v1.exe`, `0.26–3.5 ms` warm probe vs `~950 ms` cold PowerShell) with `GetCursorPos`/`SetCursorPos` and caller `HWND` auto-restore.
- Atomic 7-client config, skill, and rule synchronizer (`scripts/sync_clients.mjs`, `npm run sync` / `npm run sync:apply` covering Antigravity, `.agents`, DSH, WorkBuddy `§10.6`, Claude Code, Codex, and OpenCode with timestamped `%LOCALAPPDATA%\cua-fast-win11\client-backups\`).
- `43`-case L1–L3 QA suite (`TC-L2-10`..`TC-L2-12`, `tests/test_properties_and_bench.mjs` seeded invariants `I1`–`I4`).

### Fixed
- Installer examples enable lazy startup, and the Codex example uses the compact tool schema.
- The npm package lists the public extension files explicitly, keeping generated bridge credentials out of the package.
- MCP `protocolVersion` negotiation (`"2026-07-28" -> "2025-11-25"`), eager-mode crash-respawn handshake, deferred `prepareChildDispatch`, slice-safe `unoccludeHwndSync` retry on `chromium_occluded_no_dom` / `foreground_unavailable`, HTML5 lowercase `<svg>` skip, outermost `ownerCombo` & root-scoped `<label for>` parity across single/batch `read_fields`, `LocalMutexSecurity` + watchdog arbitration in `win32-guard.cs`, and `EBUSY` / post-write safety in `win32-guard.mjs`.

## [1.0.4] - 2026-12-08

### Added
- `read_fields` 11th pipeline action in Engine A (`extension/background.js`) and `STEP_ACTIONS` (`src/contracts.mjs`) returning structured labels, values, IDs, `checked` states, and `disabled` states.
- Concurrent multi-browser and multi-profile bridge support in `src/bg-bridge-hub.mjs` & `src/mcp-spill-proxy.mjs`: `browser` (`"chrome"` | `"edge"`) selector, aggregated `GET /api/tabs`, SemVer extension priority, and parallel `POST /api/reload`.
- Portable persistent loopback hub launcher (`scripts/run-bridge-hub.mjs`, `npm run hub`) and Antigravity Windows 11 routing rules (`rules/AGENTS.md`), plus `--no-overlay --grant existing-profile` alignment in `plugin.json`, `mcp_config.template.json`, and `install.ps1`.
- 40-case L1–L3 automated QA gate (`TC-L2-09` in `tests/run_suite.mjs`) and Chrome/Edge unattended zero-popup routing guidance (`skills/fast-web-ui-click/SKILL.md`).

### Fixed
- `BUG-15`: React/Radix ARIA `[role="combobox"]`, `[role="option"]`, `[aria-haspopup="listbox"]`, native `<select>`/`<option>`, and single-field sibling-label resolution in `pageClickStep` / `pageTypeStep`.
- `BUG-16`: Multi-browser extension aggregation, extension SemVer ordering (`compareSemver`), and `browser` + `tabId` failover across connected browser instances.
- `BUG-17`: Google OAuth account-row links (`[role="link"]`, `[data-identifier]`, `[data-email]`, `[tabindex="0"]`), checkboxes/radios (`input[type="checkbox"]`, `input[type="radio"]`), and Pass 3 computed `cursor: pointer` fallback.
- `BUG-18`: Explicit `req.tabId` missing from a Chrome profile now throws `tab_not_found:<id>` in `resolveTargetTabId` instead of silently falling back to another open tab in the wrong profile.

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
