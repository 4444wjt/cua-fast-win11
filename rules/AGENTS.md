# Windows 11 Computer-Use Routing (`cua-fast-win11` v2.0)

Route browser and GUI tasks strictly for Windows 11 using the smallest matching engine (full details: `skills/fast-web-ui-click/SKILL.md`):

| Task Boundary | Mode / Engine | Details |
|---|---|---|
| Live `http(s)://` tabs, forms, uploads | **Engine A (`run_browser_pipeline`, `mode: "auto"`)** | `O(N)` DOM/ShadowDOM indexer + `pageExecBatch` 1-IPC fusion + `4 MB` chunked `upload_file` on `127.0.0.1:17321`; `focusStolen: false`, `0` native UIA child spawns (`--browser-only`: 1 tool `625 B`; `--compact --lazy-child`: 6 tools `<= 3.5 KB`). |
| Native Win11 apps, `chrome://`/`edge://`, `native_uia` | **Engine B (`--no-overlay --grant existing-profile`)** | Lazy-spawns `cua-driver.exe` on first UIA need; tries `delivery_mode: "background"` before foreground escalation and restores caller `HWND`, cursor, and taskbar `WS_EX_TOPMOST` (`0x88`). |
| `> 8,500 B` non-image tool output | **Lossless Spill Proxy** | Persists full UTF-8 text to `%LOCALAPPDATA%/cua-driver/spills/cua-spill-<epochMs>-<id>.txt` (FIFO 20); inspect slices with ranged `read_file` unless `full_output: true` is needed. |

## Hard Win11 Safety & Anti-Popup Invariants

- **Never invoke CDP `--autoConnect` (`TypeName: "browser"` / `chrome-devtools`) on `http(s)://`**: Chrome 144+ pops an unattended-blocking `"Allow remote debugging?"` modal. Use `cua-fast-win11` (`run_browser_pipeline` -> `:17321` MV3 / pre-authorized `--grant existing-profile`).
- **Browser input & focus discipline**: Never call `bring_to_front` inside `run_script`; never use `set_value` on HTML `<input>` (use Engine A `type` or UIA foreground `click` + `ctrl+a` + `type_text`; reserve `set_value` for omnibox `view_1012`/`view_1017`). Pass `{ action: "upload_file", query, filePath }` instead of clicking `<input type="file">`.
- **Foreground UIA & occlusion**: Pass `delivery_mode: "foreground"` for `hotkey`/`press_key` and `Chrome_WidgetWin_1` UIA clicks; prepend `/* @unocclude:<hwnd> */` when Chromium occlusion hides the web tree (`totalElements < 55` without `RootWebArea`).
