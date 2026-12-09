# Windows 11 Computer-Use Routing (`cua-fast-win11`)

Pick the engine by task boundary. Refer to `skills/fast-web-ui-click/SKILL.md` for selector and script linting rules.

1. **`cua-fast-win11` MCP (default for Windows 11 browser & GUI work).** Exposes **6 eager + 58 lazy** tools via `src/mcp-spill-proxy.mjs` (`--no-overlay --grant existing-profile`): `run_browser_pipeline`, `list_windows`, `get_window_state`, `verify_state`, `run_steps`, and `run_script` load upfront within compact schema budgets while the remaining `58` tools stay lazy-loaded.
2. **Engine A (Silent MV3 Bridge on `127.0.0.1:17321`).** Default `mode="auto"` route for `http(s)://` pages across Chrome and Edge (including multiple concurrent browser profiles routed via `browser` + `tabId`). Executes `11` pipeline verbs (`open_url`, `switch_tab`, `click`, `type`, `press_key`, `wait_text`, `read_text`, `read_fields`, `sleep`, `close_tab`, `native_uia`) with zero popups and zero focus steal.
3. **Engine B (`cua-driver --no-overlay` Win11 UIA fallback).** Activates for OS file dialogs (`<input type="file">` / `IFileOpenDialog`), internal browser pages (`chrome://`, `edge://`), native desktop apps, or explicit `mode="uia"`, restoring caller `HWND` focus and taskbar topmost (`Shell_TrayWnd` `0x88`).

## Spill & Payload Hygiene

- Any non-image, non-error `tools/call` response exceeding `8,500` UTF-8 wire bytes is spilled losslessly to `%LOCALAPPDATA%/cua-driver/spills/cua-spill-<epochMs>-<id>.txt` (FIFO max 20 files), leaving a boundary-safe preview and the spill path notice.
- Inspect spilled UIA trees or `structuredContent` via targeted `read_file(StartLine, EndLine)` range reads; pass `full_output: true` only when full inline output is strictly required.

## Unattended Windows 11 Browser Rules

- Never raise, activate, or move another window unless asked. Read first; act on one exact `pid` + `window_id` (or `browser` + `tabId` in Engine A).
- **Avoid CDP `--autoConnect` (`TypeName: "browser"` / `chrome-devtools`) on Windows 11 for `http(s)://` tasks**: Chrome 144+ enforces a blocking `"Allow remote debugging?"` foreground modal every session. Keep local browsers pre-authorized via `cua-fast-win11` (`Engine A` silent MV3 bridge on `127.0.0.1:17321` / `Engine B` `--no-overlay --grant existing-profile`), and ensure remote-debugging port `56971` (`chrome://inspect/#remote-debugging`) stays disabled when unattended zero-popup automation is desired.
- Always batch multi-step flows into a single `run_browser_pipeline` or `run_script` call (`fastExt.runPipeline`); never call `bring_to_front` inside `run_script`; never use `set_value` on web HTML `<input>` (use background Engine A `type` or UIA `click` + `ctrl+a` + `type_text` foreground; reserve `set_value` for omnibox `id=view_1012` / `view_1017`).
- On `Chrome_WidgetWin_1`, pass `delivery_mode: "foreground"` for `hotkey` / `press_key` and interactive native UIA clicks; pass `/* @unocclude:<hwnd> */` when Chromium occlusion hides the web accessibility tree (`totalElements < 55` without `id=RootWebArea`).
