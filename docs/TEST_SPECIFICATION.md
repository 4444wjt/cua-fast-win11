# cua-fast-win11 Professional QA Specification (Windows 11)

## 1. 4-Tier Verification Pyramid

| Tier | Scope | Execution Target | Automation & Cases | Entry Command |
| :--- | :--- | :--- | :--- | :--- |
| **L1 — Pure Unit & Static Analysis** | UIA node scoring, `isPureIcon`, toggle/expand clickability, static `Text` filtering, `exactOut`, linter, and `runPipeline` script emission | In-process Node.js ESM (`fast_click_helper.mjs`) | **23 automated cases** (`TC-L1-01`..`TC-L1-23`) | `npm test` / `node tests/run_suite.mjs` |
| **L2 — Security, Bridge, Pipe Guard & Invariants** | `127.0.0.1:17321` loopback binding, RFC-6455 WS Bearer/Origin checks, peer promotion, MV3 zero-banner manifest, dormant SW wakeup, sleeping-tab reload, C# named-pipe Win32 guard (`<15 ms`), `GetCursorPos`/`SetCursorPos` round-trip, multi-profile routing, seeded invariants `I1`–`I4`, DSH strict JSON Schema, `O(N)` DOM bench (`>=100x`) | In-process + loopback HTTP/WS + native C# daemon (`contracts.mjs`, `bg-bridge-hub.mjs`, `win32-guard.cs`, `win32-guard.mjs`, `extension/background.js`) | **12 automated cases** (`TC-L2-01`..`TC-L2-12`) | `npm test` / `node tests/test_bridge_hub.mjs` |
| **L3 — Dual-Engine Router, Spill, Identity & Compliance** | Top-6 eager schema byte budgets (`<= 900 B` / `<= 4500 B`), Engine A primary route, Engine A->B fallback, explicit `mode="uia"`, `>8,500 B` spill proxy, config parity, portal HTML identity, open-source privacy & Windows 11-only gate | Child-process MCP stdio JSON-RPC + static/git audits (`mcp-spill-proxy.mjs`, `sanitize_audit.mjs`) | **8 automated cases** (`TC-L3-01`..`TC-L3-08`) | `npm test` / `npm run test:json` |
| **L4 — Live Interactive Windows 11 E2E** | Real Chromium/Edge browser automation on Windows 11 desktop (`WinSta0\Default`): minimized SPA pipelines, temp background tab lifecycle, native `#32770`/`IFileOpenDialog` fallback, focus & taskbar invariants | Interactive desktop Chromium/Edge + `cua-driver.exe` | **4 live scenarios** (`TC-L4-01`..`TC-L4-04`) | `npm run test:e2e` (`tests/live_win11_e2e.mjs`) |

Total automated regression suite: **43 deterministic cases** (`23 L1 + 12 L2 + 8 L3`), gating every CI build on `windows-latest` across Node 20 and Node 22.

---

## 2. Five Formal Windows 11 Desktop Invariants

| Invariant ID | Name | Verification Condition | Enforcement Layer |
| :--- | :--- | :--- | :--- |
| **`INV-MIN`** | Minimized Execution Preservation | While Engine A (`extension-background`) executes on a minimized browser (`IsIconic(hwnd) === true`), `IsIconic(hwnd)` remains `true` throughout; Engine A never invokes `windows.update({ focused: true })` or `tabs.update({ active: true })`. | `extension/background.js` |
| **`INV-FOC`** | Non-Steal / Exact Focus Restore | Engine A never changes `GetForegroundWindow()` to the target browser (`focusStolen === false`). Engine B (`mode="uia"` or native dialog fallback) with `restoreFocus: true` restores `GetForegroundWindow()` to the exact caller `HWND` (`focusRestoredExact === true`). | `src/win32-guard.mjs` (`Invoke-ForceForeground`, `AttachThreadInput`) |
| **`INV-TRAY`** | Taskbar Topmost Integrity | `Shell_TrayWnd` extended style retains `WS_EX_TOPMOST` (`trayExHex === "0x88"`, `(ex & 0x8) !== 0`) after every UIA unocclusion or focus restoration cycle. | `src/win32-guard.mjs` |
| **`INV-OVL`** | Zero Cursor Overlay Ghosting | Visible `Cua.AgentCursorOverlay` window count equals `0` (`overlayCount === 0`) via `--no-overlay` forwarding and active `ShowWindow(SW_HIDE)` sweep. | `src/mcp-spill-proxy.mjs` + `src/win32-guard.mjs` |
| **`INV-CLEAN`** | Zero Resource Leakage | Temporary background tabs opened with `newTab: true` when paired with `close_tab` are guaranteed removed (`tabCountAfter === tabCountBefore`) even on step error (`ephemeralTabIds`), and `127.0.0.1:17321` releases cleanly on MCP exit. | `extension/background.js` + `src/bg-bridge-hub.mjs` |

### Zero-Popup Execution Boundary (`Engine A` vs `Engine B`)

| Route / Operation | Window Popup Behavior | Focus Impact | When Used |
| :--- | :--- | :--- | :--- |
| **Engine A (`mode="extension"`, default `auto` on `http(s)://`)** | **0 popups**, works with browser minimized or occluded | **0 focus steal** | Multi-step DOM clicks, typing, `pressEnter`, `wait_text`, `read_text`, background `newTab` searches, `close_tab`, silent `reload_extension` |
| **Engine B (`mode="uia"` or explicit UIA handoff)** | Brief foreground unocclusion (`~0.1–0.3 s` when Chromium is occluded behind fullscreen windows) | Immediately restored to caller `HWND` (`INV-FOC`) | Native Win32 `<input type="file">` pickers (`IFileOpenDialog`), `chrome://`/`edge://` restricted URLs, desktop windows |

---

## 3. Full Test Case Traceability Matrix

### Tier L1 — Unit & Resolver (`TC-L1-01` .. `TC-L1-23`)
Run via `skills/fast-web-ui-click/scripts/fast_click_helper.mjs --self-test` and aggregated by `tests/run_suite.mjs`:

| ID Range | Coverage Group | Verified Cases |
| :--- | :--- | :--- |
| `TC-L1-01`..`TC-L1-05` | Role resolution & strict match | Exact target resolution, ambiguous target rejection, case/whitespace normalization, substring vs exact precedence |
| `TC-L1-06`..`TC-L1-10` | Icon+label pairing & Chrome exclusions | `isPureIcon` PUA/empty glyph detection, adjacent sibling label pairing, Chrome `View my courses`/`Search tabs` omission |
| `TC-L1-11`..`TC-L1-15` | Script validation & linting | Blocking forbidden `bring_to_front`, blocking web HTML `<input>` `set_value` while permitting WinUI omnibox `id=view_1012`, stale snapshot checks |
| `TC-L1-16`..`TC-L1-20` | Closed-loop & pipeline codegen | `buildClosedLoopRunScript` & `buildMultiStepPipelineScript` emission, poll backoff intervals, SPA reload guard, URL normalization |
| `TC-L1-21`..`TC-L1-23` | Edge/Chromium clickability parity | `rolePrefer` narrowing, `actions=[toggle,expand]` recognition, suppressing static `Text` `[actions=[text]]` false ambiguity against real toggle buttons |

### Tier L2 — Bridge Security, MV3 Lifecycle, Win32 Guard & Invariants (`TC-L2-01` .. `TC-L2-12`)

| Test ID | Assertion | Artifact / Module |
| :--- | :--- | :--- |
| `TC-L2-01` | `BRIDGE_HOST === "127.0.0.1"` and `BRIDGE_DEFAULT_PORT === 17321` | `src/contracts.mjs` |
| `TC-L2-02` | `STEP_ACTIONS` exports exact 12-verb pipeline contract (including `read_fields` and `upload_file`) | `src/contracts.mjs` |
| `TC-L2-03` | `extension/manifest.json` restricts permissions to `["scripting","tabs","alarms"]` (zero `"debugger"` infobar) | `extension/manifest.json` |
| `TC-L2-04` | Extension SW implements `ROLE_PREFER_SELECTORS`, `candidates` payload, `chrome.tabs` wakeup hooks, `ephemeralTabIds` cleanup, `wakeTabIfNeeded` + transient frame-swap retry, and silent `reload_extension` WS handler | `extension/background.js` |
| `TC-L2-09` | Engine A and hub support ARIA combobox/option, sibling labels, `read_fields`, `tab_not_found` failover, OAuth/pointer clicks, `upload_file`, and `/api/reload` | `extension/background.js`, `src/bg-bridge-hub.mjs` |
| `TC-L2-10` | Native C# 5.0 named-pipe probe parity, warm pipe latency (`<15 ms` median), and forced PowerShell rollback | `src/win32-guard.cs`, `src/win32-guard.mjs` |
| `TC-L2-11` | Foreground `run_script`/direct tool auto-restore policy & `GetCursorPos`/`SetCursorPos` round-trip | `src/mcp-spill-proxy.mjs`, `src/win32-guard.mjs` |
| `TC-L2-12` | Seeded property invariants (`I1`–`I4`), DSH strict JSON Schema subset, MCP protocol negotiation, and `>=100x` `O(N)` DOM indexer benchmark | `tests/test_properties_and_bench.mjs` |
| `TC-L2-05` | Loopback hub enforces Bearer/`Origin` rejection and disables UIA steal on `bridge_timeout` | `src/bg-bridge-hub.mjs` |
| `TC-L2-06` | Win32 guard implements `AttachThreadInput`, `Invoke-ForceForeground`, `Shell_TrayWnd` heal, and overlay hide | `src/win32-guard.mjs` |
| `TC-L2-07` | Authenticated RFC-6455 HTTP/WS hub, multi-instance leader->peer auto-promotion, and mocked DOM executor suite (`ALL_BRIDGE_HUB_TESTS_PASSED`) | `tests/test_bridge_hub.mjs` |
| `TC-L2-08` | Ephemeral `extension/bridge-config.json` secret file stays git-ignored and untracked | `.gitignore`, git index |

### Tier L3 — Router, Spill, Config Parity, Identity & Compliance (`TC-L3-01` .. `TC-L3-08`)

| Test ID | Assertion | Artifact / Module |
| :--- | :--- | :--- |
| `TC-L3-01` | Eager tool schema stays within compact budget (`run_browser_pipeline <= 900 B`, Top-6 <= `4500 B`) | `tests/test_proxy_router.mjs` |
| `TC-L3-02` | `mode="auto"` routes DOM workflows to Engine A (`extension-background`, `focusStolen: false`) when connected | `tests/test_proxy_router.mjs` |
| `TC-L3-03` | Engine A hands off cleanly to Engine B (`hybrid-extension-then-uia`) when native OS dialog or restricted scheme is hit | `tests/test_proxy_router.mjs` |
| `TC-L3-04` | Explicit `mode="uia"` executes Engine B directly with focus preservation | `tests/test_proxy_router.mjs` |
| `TC-L3-05` | Responses `> 8,500 B` spill losslessly to disk while staying compact inline | `tests/test_proxy_router.mjs` |
| `TC-L3-06` | `plugin.json`, `mcp_config.template.json`, and `install.ps1` declare `run_browser_pipeline` eager + `--grant existing-profile` | Packaging configs |
| `TC-L3-07` | Benchmark Portal `<title>`, `.brand`, and `<h1>` all match `"cua-fast-win11 Benchmark Portal"` | `bench/spa-portal.html` |
| `TC-L3-08` | Zero binaries, zero personal paths/usernames/emails/non-loopback IPv4, zero non-Windows 11 instructions | `scripts/sanitize_audit.mjs` |

### Tier L4 — Live Interactive Windows 11 Desktop Scenarios (`TC-L4-01` .. `TC-L4-04`)

| Test ID | Scenario | Required Pass Criteria |
| :--- | :--- | :--- |
| `TC-L4-01` | Minimized SPA Multi-Step Pipeline (`SW_MINIMIZE`, `mode="auto"` / `"extension"`) | `ok: true`, `remainedMinimized: true`, `focusStolen: false`, `trayExHex: "0x88"`, `overlayCount: 0` |
| `TC-L4-02` | Background Temporary Tab Navigation + Form Submit + Auto-Close (`newTab: true`, `pressEnter: true`, `close_tab`) | `ok: true`, `remainedMinimized: true`, `focusStolen: false`, `tabCountAfter === tabCountBefore` |
| `TC-L4-03` | Occluded Browser Engine B UIA Read / Native `#32770` File Dialog + Focus Restore (`mode="uia"`, `restoreFocus: true`) | `ok: true`, `focusRestoredExact: true`, `trayExHex: "0x88"`, `overlayCount: 0` |
| `TC-L4-04` | Post-Test Listener & Tab Cleanup Check | Zero orphaned `127.0.0.1:17321` sockets (`LISTEN_17321 === 0`), zero residual extension setup tabs |

---

## 4. Sanitized Real-Browser Defect & Regression Ledger (`BUG-01` .. `BUG-18`)

All 18 defects below were uncovered during live real-browser desktop testing on Windows 11 and sealed with permanent code + test gates:

| Bug ID | Defect Discovered in Live Testing | Root Cause | Fix Implemented | Regression Guard |
| :--- | :--- | :--- | :--- | :--- |
| `BUG-01` | `run_browser_pipeline` hidden in MCP host under eager allowlist | Tool missing from `tools` eager map in MCP manifests | Added `"run_browser_pipeline": { "eager": true }` first across configs | `TC-L3-01`, `TC-L3-06` |
| `BUG-02` | Engine B blocked from inspecting user-authorized browser profile | Missing `--grant existing-profile` launch argument | Added `"--grant", "existing-profile"` in templates and installer | `TC-L3-06` |
| `BUG-03` | Background search/lifecycle lacked `press_key`, `pressEnter`, `newTab`, `close_tab(urlPattern)` | Incomplete action verb coverage across schema, proxy, and SW | Implemented all 4 capabilities in `contracts.mjs` & `background.js` | `TC-L2-02`, `TC-L2-07` |
| `BUG-04` | Ambiguous clicks returned generic error without DOM disambiguation metadata | `pageClickStep` lacked `ROLE_PREFER_SELECTORS` and structured `candidates` | Added `ROLE_PREFER_SELECTORS` + top-8 `candidates` diagnostics | `TC-L2-04`, `TC-L2-07` |
| `BUG-05` | Internal extension switches matched preceding static `Text` row instead of `Button` | `isClickable` missed `actions=[toggle,expand]` and didn't demote `actions=[text]` | Updated `fast_click_helper.mjs` & `mcp-spill-proxy.mjs` | `TC-L1-21`..`TC-L1-23` |
| `BUG-06` | `get_window_state` spill proxy stripped `structuredContent`; stale tokens reused after verification read | Default `<=8.5 KB` spill strips JSON; snapshot ID invalidates on next read | Always extract snapshot ID from single read or use `full_output: true` | `TC-L3-05` |
| `BUG-07` | Browser file dialog spawned under child `msedge.exe` PID; closing it triggered cross-PID `foreground_unavailable` | Native `IFileOpenDialog` runs under a helper PID, returning focus to parent HWND on accept | Discover modal dialogs by `app` rather than `pid`; verify modal closure directly | `TC-L4-03` |
| `BUG-08` | Suspended MV3 Service Worker needed slow alarm tick to reconnect after idle gap | Only `onInstalled`/`onStartup`/`alarms` triggered `connectBridge(false)` | Added `chrome.tabs` (`onActivated`, `onCreated`, `onUpdated`) wakeup hooks | `TC-L2-04` |
| `BUG-09` | Live search tab timed out strictly on `status==="complete"` and leaked the temporary tab | `open_url` blocked on subresources and returned before `close_tab` cleaned up `newTab` | Added DOM-interactive probing after `450 ms` + `ephemeralTabIds` cleanup on error | `TC-L2-04`, `TC-L4-02` |
| `BUG-10` | Multi-step pipeline hit static `15 s` bridge timeout and fell back onto wrong browser family | Flat `DEFAULT_REQUEST_TIMEOUT_MS`; `bridge_timeout` triggered Engine B without browser match | Dynamic `computePipelineTimeoutMs`, `fallbackToUia` disabled on `bridge_timeout`, `preferredApp` filter | `TC-L2-05` |
| `BUG-11` | Inactive background browser tabs (Sleeping Tabs) hung `chrome.scripting.executeScript` for `33+ s` | `runInTab` lacked `Promise.race` timeout and `resolveTargetTabId` did not wake discarded/frozen tabs | Added `withTimeout` + `wakeTabIfNeeded` background reload & readiness wait | `TC-L2-04`, `TC-L4-01` |
| `BUG-12` | Occluded browser behind maximized window failed UIA DOM rebuild under Windows 11 Foreground Lock | Hidden child PowerShell `SetForegroundWindow` blocked without thread input attach | Added `AttachThreadInput` + `HWND_TOPMOST -> HWND_NOTOPMOST` + `Shell_TrayWnd` topmost re-verify | `TC-L2-06`, `TC-L4-03` |
| `BUG-13` | Rapid navigation right after sleeping-tab reload raced `Frame with ID 0 was removed.` | `chrome.scripting.executeScript` hit transient main-frame swap during async reload | Added 3-attempt transient frame-swap retry in `runInTab` + post-reload settle wait | `TC-L2-04`, `TC-L4-01` |
| `BUG-14` | Reloading unpacked extension builds required opening internal extensions UI in foreground | No silent WebSocket RPC for self-reloading the Service Worker | Added `{ type: "reload_extension" }` WS handler calling `chrome.runtime.reload()` | `TC-L2-04`, `TC-L2-07` |
| `BUG-15` | React/Radix custom `[role="combobox"]` and sibling-labeled form controls missed by native input selectors | `pageClickStep`/`pageTypeStep` missed `[role="combobox"]`/`[role="option"]` and single-field sibling text labels | Added Combobox/Option selectors, sibling-label resolution, native `<select>`, and `read_fields` verb | `TC-L2-02`, `TC-L2-07`, `TC-L2-09` |
| `BUG-16` | Multi-browser sessions (`Chrome` + `Edge`) routed only to a single active extension socket | Hub did not aggregate tabs or sort extensions by browser/SemVer with `POST /api/reload` | Added `detectBrowserName`, `compareSemver`, aggregated `/api/tabs`, `/api/reload` broadcast, and `browser` routing | `TC-L2-07`, `TC-L2-09` |
| `BUG-17` | OAuth account chooser links, checkboxes, and `cursor: pointer` divs were unclickable | Clickable list missed `[role="link"]`, `[data-identifier]`, `input[type="checkbox"]`, and pointer leaf nodes | Expanded selector coverage + Pass 3 `cursor: pointer` fallback and `checked`/`disabled` state in `read_fields` | `TC-L2-07`, `TC-L2-09` |
| `BUG-18` | Multi-profile Chrome connections hijacked `req.tabId` belonging to another profile | `resolveTargetTabId` swallowed `chrome.tabs.get(req.tabId)` errors with empty `catch {}` and fell through to `findMatchingTab()` | Throw `tab_not_found:<id>` when explicit `req.tabId` is absent so hub fails over to the owning profile | `TC-L2-07`, `TC-L2-09` |

---

## 5. Execution & CI Commands

```powershell
# Run unified 43-case L1-L3 automated test matrix
npm test

# Emit structured JSON QA report for CI pipelines
npm run test:json

# Run live interactive Windows 11 desktop & Chromium E2E
npm run test:e2e

# Run standalone open-source privacy & Windows 11-only compliance audit
npm run audit
```
