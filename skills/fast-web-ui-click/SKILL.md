---
name: fast-web-ui-click
description: >-
  Windows 11 fast web, browser, script, and GUI clicking with dual-engine routing
  (zero-focus background extension bridge + Win11 UIA background-first fallback),
  icon+label click recovery, Chromium unocclusion, focus restoration, and
  taskbar topmost protection.
---

# Fast Web & UI Click (Windows 11 Dual-Engine Skill)

Cut Windows 11 Chrome/Edge, webview, and desktop GUI click latency down to sub-second background execution or **1-call closed-loop UIA pipelines** while preventing navbar icon click misses, Chromium occlusion blanks, stray cursor overlays, focus theft, and taskbar topmost demotion. Targets **Windows 11 only**.

## 1. Dual-Engine Browser Routing (`run_browser_pipeline`)

When `mcp-spill-proxy.mjs` is active, `run_browser_pipeline` is the **first** eager MCP tool:

1. **Engine A — Zero-Focus Background Extension (`routeUsed: "extension-background"`)**:
   - Connects over authenticated localhost WebSocket (`127.0.0.1` via `bg-bridge-hub.mjs`) to the Manifest V3 browser extension.
   - Executes `open_url`, `switch_tab`, `click`, `type`, `wait_text`, `read_text`, and `sleep` directly in the live browser tab with **`focusStolen: false`** and **0 UIA child calls**.
2. **Hybrid Handoff (`routeUsed: "hybrid-extension-then-uia"`)**:
   - When Engine A hits a step requiring OS-level UIA (such as `native_uia` or a native file picker dialog returning `fallbackToUia: true`), the proxy automatically slices `steps.slice(completedSteps)`, executes remaining steps in Engine B, and merges `reads`.
3. **Engine B — Win11 UIA Background-First + Focus Restore (`routeUsed: "uia-background-first"`)**:
   - Used in `mode: "uia"` or when no extension is connected.
   - Snapshots the caller's foreground HWND via `probeDesktopStateSync()`, tries `delivery_mode: "background"` + `[50, 90]` ms delta poll first, and escalates to `foreground` / sibling `altToken` / Omnibox `href` / SPA `Reload` only if state did not change.
   - Guarantees `restoreForegroundAndHealTraySync(prevFg)` in a `finally` block so `Cua.AgentCursorOverlay` is hidden, `Shell_TrayWnd` `WS_EX_TOPMOST` (`0x88`) is preserved, and the caller's foreground window is restored.

## 2. Zero-Loss Peak-Speed Model Routing

Never keep a clear click task spinning inside Plan Mode or multi-turn reasoning loops:

1. **Plan-Mode Fast Exit**: On an unambiguous click request, issue a 1-sentence plan exit immediately.
2. **Surface & Task Routing Table**:

| Scenario | Fastest Zero-Loss Route / Model | Why It Stays Accurate & Fast |
|---|---|---|
| Live Chrome/Edge with extension bridge connected | **1-call `run_browser_pipeline` (`mode: "auto"`)** | Zero focus theft, DOM-exact selectors, ~10–150 ms per pipeline |
| External Chrome/Edge (`http(s)://`, unattended) | **1-call `run_browser_pipeline` (`mode: "auto"`)**; avoid `TypeName: "browser"` / CDP `--autoConnect` | Avoids Chrome 144+ `"Allow remote debugging?"` modal popup; uses silent Engine A or pre-authorized `--grant existing-profile` Engine B |
| External Chrome/Edge or Win11 GUI (`1` step, UIA token resolvable, parent ctx `<= 40K`) | **Direct 1-call `run_browser_pipeline` or `run_script` (`fastExt.clickSmart`)** | 0 subagent spawn hop and 0 `.png` reads into main context |
| External browser / GUI pure-UIA multi-step pipeline (`2–6` steps, `0` screenshots, parent ctx `<= 80K`) | **Direct 1-call `run_browser_pipeline` or `fastExt.runPipeline` (`--emit-pipeline`)** | Background-first clicks + `/* @unocclude:<hwnd> */` + auto focus restore |
| External browser / GUI needing `.png` pixel coordinates, `> 6` turns, or parent ctx `> 80K` | `define_subagent` (`fast-click-runner`) + **`Model: "flash"`** (reuse via `send_message`) | Keeps PNG screenshots isolated inside subagent |
| Pure text/UIA polling (`0` screenshots, `0` codegen) | `fast-click-runner` with `Model: "flash_lite"` | Lowest-latency text verification |
| Standalone Gemini API / SDK scripts | `gemini-4-neon` (codegen) / `gemini-4-hydrogen` (`store: true` visual loop) / `gemini-decision-1` (`v1beta` `0`-output-token check) / `gemini-3.5-flash-lite` (text-only filter) | Matches model tier to subtask |

Generate pre-linted 1-call scripts anytime from `<REPO_ROOT>`:
- Single click: `node "<REPO_ROOT>/skills/fast-web-ui-click/scripts/fast_click_helper.mjs" --emit --pid 8776 --window-id 329682 --target "Learning Content"`
- Multi-step pipeline (`backgroundFirst: true` default, Chrome `view_1012` + Edge `view_1017` omnibox):
  `node "<REPO_ROOT>/skills/fast-web-ui-click/scripts/fast_click_helper.mjs" --emit-pipeline --pid <pid> --window-id <wid> --steps-file <steps.json> [--fastext] [--unocclude] [--background-first] [--restore-focus]`

## 3. 1-Call Closed-Loop UIA & 3-Stage Click Ladder

1. **Minimized & `WindowOcclusionTrackerWin` Guard**: Check `cua.listWindows({ pid })` (abort if minimized `bounds.x <= -30000`). If Chrome or Edge is NOT on a blank tab and `id=RootWebArea` / `docUrl` is missing (`totalElements < 55`), fail fast with `chromium_occluded_no_dom` and unocclude via `unoccludeHwndSync` (or [unocclude_hwnd.ps1](./scripts/unocclude_hwnd.ps1)) before retrying.
2. **Bidirectional Icon+Label UIA Resolution**:
   - **Upward**: Resolve unnumbered static leaves (`- Text "..."`) to their nearest clickable `[N]` ancestor, ignoring `Pane`/`Window`/`Document` containers and Chrome (`view_1012`) / Edge (`view_1017`) omnibox nodes.
   - **Downward & Sibling Merge**: Match by `label`, `id=...`, or `help=...`. Pair unlabeled icon links with adjacent labeled siblings via `isPureIcon` and collapse exact label/ID hits via `exactOut`.
3. **Background-First + 3-Stage Escalating Ladder** (verify ONLY by **before/after state delta**: `ui_tree_revision`, `addr`, `docUrl`, `tabCount`, or `selectedTab`; NEVER `tree_markdown.includes(href)`):
   - **Stage 0 (Background-First)**: Try `click` with `delivery_mode: "background"` and poll `[50, 90]` ms. If state changed, return immediately with `deliveryUsed: "background"`.
   - **Stage 1**: Re-resolve candidate on fresh snapshot and click with `delivery_mode: "foreground"`. Poll `[60, 100, 160, 240]` ms.
   - **Stage 2**: If unchanged and `altToken` exists, re-resolve alternate sibling token and click (`foreground`).
   - **Stage 3**: If still unchanged and `target.href` is `http(s)://`, set `view_1012` / `view_1017` omnibox `set_value(target.href)` → `press_key("return", delivery_mode: "foreground")`.
4. **Chromium SPA Stall Auto-Reload**: If omnibox URL updated while `RootWebArea` froze on the old route, click `Button "Reload"` and poll until DOM mounts.

## 4. Hard Win11 Pitfall Guards

- **Never call `bring_to_front` inside `run_script`**: Use `run_browser_pipeline`, `/* @unocclude:<hwnd> */`, or [unocclude_hwnd.ps1](./scripts/unocclude_hwnd.ps1).
- **Overlay & Taskbar Protection**: Proxy spawns `cua-driver.exe mcp --no-overlay` by default, hides any stray `Cua.AgentCursorOverlay` HWNDs (`SW_HIDE`), and restores `Shell_TrayWnd` `WS_EX_TOPMOST` (`0x88`) after foreground operations.
- **HTML `<input>` vs Browser Omnibox (`view_1012` / `view_1017`)**: Never call `set_value` on web page HTML `<input>` controls; reserve `set_value` for browser omniboxes and use `click(foreground)` → `hotkey(["ctrl","a"], foreground)` → `type_text(foreground)` on HTML inputs. Auto-dismiss any `"Allow remote debugging?"` (`Cancel`) modal.
- **Preserve `screenshot_frame` for pixel fallback**: Make `get_window_state({ include_screenshot: true, screenshot_out_file })` the **last** call before pixel `click({ x, y })`.
- **No unrequested focus theft & strict safety**: Never restore minimized windows unless requested; never raise unrelated windows; never solve or bypass any CAPTCHA/anti-bot gate.

## References & Helpers

- Helper, v4 resolver & CLI linter/generator: [fast_click_helper.mjs](./scripts/fast_click_helper.mjs)
- Chromium unocclusion + focus/tray restore Win32 helper: [unocclude_hwnd.ps1](./scripts/unocclude_hwnd.ps1)
- Subagent template, `codex-cu-bridge` `cu_js` loop & Gemini 4 SDK recipes: [win11_fast_click_playbook.md](./references/win11_fast_click_playbook.md)
