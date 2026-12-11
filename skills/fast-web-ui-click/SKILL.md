---
name: fast-web-ui-click
description: >-
  Windows 11 zero-focus fast web, browser, and GUI automation via dual-engine
  routing (O(N) fused MV3 bridge + Win11 UIA background-first fallback),
  4 MB chunked file uploads, Chromium unocclusion, and focus/taskbar protection.
---

# Fast Web & UI Click (Windows 11 v2.0)

Zero-focus, sub-second Chrome/Edge & Win11 GUI automation on **Windows 11 only**.

## 1. Dual-Engine Routing (`run_browser_pipeline`)

Prefer `run_browser_pipeline` as the primary browser entrypoint (`--browser-only`: 1 tool, `625 B`; `--compact --lazy-child`: 6 eager tools `<= 3.5 KB`, `0` native `cua-driver.exe` child spawns until UIA is needed):

1. **Engine A — Background MV3 Bridge (`127.0.0.1:17321`, `routeUsed: "extension-background"`)**:
   - **In-Page Micro-Batching & `O(N)` DOM Indexer**: Fuses contiguous main-frame steps (`click`, `type`, `press_key`, `wait_text`, `read_text`, `read_fields`, `sleep <= 500ms`) into 1 `executeScript` IPC using open-ShadowRoot + `label[for]` + `[role="combobox"]` canonical indexing (`focusStolen: false`, `0` UIA calls).
   - **Silent File Uploads (`upload_file`)**: Pass `{ action: "upload_file", query, filePath }` to stream local files (`0 B..500 MB+`) via `4 MB` chunks (`/api/staged-file` -> `DataTransfer`), never opening an OS file dialog.
2. **Hybrid Handoff (`routeUsed: "hybrid-extension-then-uia"`)**:
   - Explicit `native_uia` (or `allowUiaFallback: true`) slices `steps.slice(completedSteps)` to Engine B and merges `reads`.
   - Clicking `<input type="file">` or a `<label>` for it halts before native dialog open (`file_dialog_requires_uia_use_upload_file_step`).
3. **Engine B — Win11 UIA Background-First + Focus Restore (`routeUsed: "uia-background-first"`)**:
   - Runs `mode: "uia"` or extension-disconnected fallbacks; tries `delivery_mode: "background"` + `[50, 90]ms` delta poll before foreground/sibling/Omnibox/`Reload` escalation, and restores foreground `HWND`, cursor, tray `WS_EX_TOPMOST` (`0x88`), and hidden overlay cleanup in `finally`.

## 2. Routing Table & CLI Helpers

| Scenario | Route / Model | Reason |
|---|---|---|
| Live Chrome/Edge (`http(s)://`) | **1-call `run_browser_pipeline` (`mode: "auto"`)** | Fused Engine A batch, `focusStolen: false`, `0` CDP popups |
| Pure UIA (`<= 6` steps, `0` PNGs) | **1-call `run_browser_pipeline` or `fastExt.runPipeline`** | `/* @unocclude:<hwnd> */` + background-first + auto restore |
| `.png` pixel coordinates / `> 6` turns / `> 80K` ctx | `fast-click-runner` (`Model: "flash"`, reuse via `send_message`) | Isolates `.png` reads from main prompt cache |
| Non-`cua` text/polling verification | `Model: "flash_lite"` | Lowest TTFT text polling |

CLI helpers from `<REPO_ROOT>`:
- `node "<REPO_ROOT>/skills/fast-web-ui-click/scripts/fast_click_helper.mjs" --emit-pipeline --pid <pid> --window-id <wid> --steps-file <steps.json> [--fastext] [--unocclude]`

## 3. UIA 3-Stage Ladder & Win11 Hard Guards

1. **Occlusion & Minimized Guard**: Abort minimized Chrome/Edge (`bounds.x <= -30000`); if `!BlankTab` & `totalElements < 55` without `RootWebArea`, fail `chromium_occluded_no_dom` and unocclude via `unoccludeHwndSync` / [unocclude_hwnd.ps1](./scripts/unocclude_hwnd.ps1).
2. **State-Delta Ladder**: Verify transitions ONLY by `ui_tree_revision`/`addr`/`docUrl`/`selectedTab` delta (never `tree_markdown.includes(href)`): `Stage 0` background click -> `Stage 1` foreground click -> `Stage 2` alternate sibling token -> `Stage 3` Omnibox (`view_1012` Chrome / `view_1017` Edge) `set_value(href)` + `return` -> `Button "Reload"` if SPA froze.
3. **Strict Bans**: Never use CDP `--autoConnect` (`chrome-devtools` Chrome 144+ modal); never call `bring_to_front` in `run_script`; never call `set_value` on HTML `<input>` (reserve for `view_1012`/`view_1017`); pass `delivery_mode: "foreground"` for `hotkey`/`press_key` and UIA `Chrome_WidgetWin_1` clicks; keep `screenshot_frame` fresh before pixel `[x,y]` clicks; never bypass CAPTCHA/anti-bot gates.

## References

- [fast_click_helper.mjs](./scripts/fast_click_helper.mjs) · [unocclude_hwnd.ps1](./scripts/unocclude_hwnd.ps1) · [win11_fast_click_playbook.md](./references/win11_fast_click_playbook.md)
