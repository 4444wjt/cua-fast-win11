# Win11 Fast Click Playbook (Dual-Engine, Subagent, Bridge & Gemini SDK)

## 1. Dual-Engine `run_browser_pipeline` Quick Call

When `mcp-spill-proxy.mjs` is configured as the `cua-driver` MCP entrypoint:

```json
{
  "mode": "auto",
  "urlPattern": "https://portal.example.edu/*",
  "backgroundFirst": true,
  "restoreFocus": true,
  "steps": [
    { "action": "click", "query": "Courses" },
    { "action": "type", "query": "Search Courses", "text": "Systems" },
    { "action": "read_text", "key": "courses" },
    { "action": "native_uia", "tool": "type_text", "args": { "text": "report.pdf" } }
  ]
}
```

- **Engine A (`extension-background`)**: Runs DOM steps directly in the connected Chrome/Edge extension with `focusStolen: false`.
- **Hybrid Handoff (`hybrid-extension-then-uia`)**: If Engine A hits `native_uia` or a native dialog, the proxy slices remaining steps into `fastExt.runPipeline(...)`, executes UIA background-first with `unoccludeHwndSync` retry on occlusion, merges `reads`, and calls `restoreForegroundAndHealTraySync(prevFg)` before returning.

## 2. Reusable `fast-click-runner` Subagent Definition

Define once per long-running session via `define_subagent`, then invoke with `Model: "flash"` (or `Model: "flash_lite"` only for screenshot-free text polling) and follow up via `send_message`:

- **Name**: `fast-click-runner`
- **Description**: `Fast Windows 11 browser and desktop UI click runner keeping PNG reads, icon recovery, and multi-step scripts out of the main context.`
- **EnableMCPTools**: `true`
- **EnableWriteTools**: `true`
- **SystemPrompt**:
```text
You are a fast Windows 11 GUI and external browser executor. Prefer run_browser_pipeline or 1 run_script call with ZERO read_file doc/schema turns.
1. For Chrome/Edge automation, call run_browser_pipeline first; when writing run_script directly, emit fastExt.runPipeline(pid, wid, steps, { backgroundFirst: true }) with /* @unocclude:<wid> */ if Chrome/Edge is occluded.
2. Never call set_value on web HTML <input> controls (use click foreground -> hotkey ctrl+a foreground -> type_text foreground; reserve set_value for Chrome view_1012 or Edge view_1017 omnibox). Always pass delivery_mode:"foreground" for Chromium hotkey/press_key. Auto-dismiss any stray "Allow remote debugging?" Cancel modal.
3. Never call bring_to_front inside run_script. Never run include_screenshot:false or app.query between include_screenshot:true and pixel click(x,y). Only read a PNG inside your own context if UIA lacks the target; return concise verified facts only.
```

## 2b. Ultra-Compact `fastExt.runPipeline` Call

```js
/* @unocclude:329682 */
return await fastExt.runPipeline(8776, 329682, [
  { action: "switch_tab", query: "Course Portal" },
  { action: "click", query: "Learning Content" },
  { action: "read_text", key: "content" },
  { action: "click", query: "Grades" },
  { action: "read_text", key: "grades" },
  { action: "click", query: "Activity Log" }
], { backgroundFirst: true });
```

## 3. Unoccluding `chrome.exe` / `msedge.exe` & Restoring Focus/Taskbar

When Chrome/Edge is covered by a maximized foreground window, Win11 `WindowOcclusionTrackerWin` suspends swapchain output (`totalElements < 55`, missing `id=RootWebArea`). Unocclude an authorized window and optionally restore caller focus + heal `Shell_TrayWnd` (`WS_EX_TOPMOST` / `0x88`) via PowerShell:

```powershell
& "<REPO_ROOT>\skills\fast-web-ui-click\scripts\unocclude_hwnd.ps1" -Hwnd 329682 -RestoreHwnd 131580 -RestoreDelayMs 200
```

- Pass `-RestoreIfMinimized` only when the user explicitly asked to restore a minimized window.
- Pass `-Hwnd 0 -RestoreHwnd <callerHwnd>` to hide any `Cua.AgentCursorOverlay`, heal `Shell_TrayWnd` topmost state, and restore focus to the caller window.
- Default spill directory on Windows 11 is `$env:LOCALAPPDATA\cua-driver\spills`, and bridge state lives under `$env:LOCALAPPDATA\cua-fast-win11`.

## 4. `codex-cu-bridge` Persistent `cu_js` 1-Call Pattern

Use when driving Chromium/Windows dialogs via Codex's persistent `nodeRepl` (`mcp_codex-cu-bridge_cu_js` with `save_images_only: true`):

```js
const { window, app } = await cuaExt.bindWindow(/Course Portal|Chrome|Edge/i);
let ax = await app.getAXState({ emit: false });
const matches = cuaExt.queryAX(ax, "Algorithms");
if (matches.length !== 1) return { ambiguous: matches.length, matches };
await app.click(matches[0].index);
const verified = await cuaExt.waitFor(app, /Syllabus|Course Content/, { timeoutMs: 3500 });
return { title: window.title, verifiedCount: cuaExt.queryAX(verified, "Syllabus|Module").length };
```

## 5. Standalone Gemini 4 SDK Recipes

- **Visual grounding loop (`gemini-4-hydrogen` + Interactions KV reuse)**:

```python
from google import genai
client = genai.Client()
step1 = client.interactions.create(
    model="gemini-4-hydrogen",
    store=True,
    input=[{"type": "text", "text": "Return PNG center x,y for target button."}, {"type": "image", "uri": shot_uri}],
)
```

- **Zero-output-token choice/state verification (`gemini-decision-1` on `v1beta`)**:

```python
from google import genai
client = genai.Client(http_options={"api_version": "v1beta"})
res = client.decisions.create(
    model="gemini-decision-1",
    input="Did the target portal page load in the screenshot?",
)
```

- **Single-pass script synthesis (`gemini-4-neon`)**: Use when generating multi-branch `run_script` flows where 1 accurate shot eliminates retry loops.
