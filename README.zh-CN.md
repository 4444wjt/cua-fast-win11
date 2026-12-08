# cua-fast-win11

> **仅面向 Windows 11** —— 双引擎浏览器与桌面 UI 自动化（UIA）MCP 方案：将静默 Manifest V3 浏览器扩展（**Engine A**）与 `cua-driver` Rust 原生 UIA（**Engine B**）融合，支持单次调用 `runPipeline` 与 `>8.5 KB` 响应落盘防爆上下文。

[English Documentation (README.md)](./README.md)

## 为什么现有方案在 Windows 11 上面临“不可能三角”

在 Windows 11 上自动化已登录网页工作流与原生桌面弹窗时，现有工具往往被迫在三者之间妥协：

| 方案类型 | 优势 | Windows 11 痛点 |
|---|---|---|
| **CDP / Playwright 重启模式** | DOM 操作直接 | 需带远程调试端口重启浏览器，破坏已有登录态 Profile，且易触发自动化环境特征识别 |
| **纯扩展类 MCP** | 可复用已登录标签页 | 交互弹窗打断流程；缺少单次 `runPipeline` 批处理与 `>8.5 KB` 落盘保护；无法接管 Windows 11 原生系统弹窗（`<input type="file">` 文件选择框、WinUI 3 / 资源管理器） |
| **纯 UIA / 截图循环代理** | 覆盖桌面与系统弹窗 | 多轮看图拉高端到端耗时；窗口被遮挡时 `WindowOcclusionTrackerWin` 挂起渲染导致无 DOM/灰屏；纯图标+文字拆分链接漏点；网页 `<input>` 拒绝 UIA `ValuePattern`；全屏光标遮罩导致 Windows 11 任务栏 `Shell_TrayWnd` `WS_EX_TOPMOST` 从 `0x88` 降级为 `0x80` 消失 |

`cua-fast-win11` 通过 `127.0.0.1` 本地静默 MV3 桥接优先承接网页 DOM 操作，同时保留 `cua-driver` 原生桌面引擎负责防遮挡唤醒、系统文件对话框与原生 UIA 兜底，打破上述三难权衡。

## 架构设计

```mermaid
flowchart LR
  Agent["MCP Client / Agent"] --> Proxy["mcp-spill-proxy.mjs (>8.5 KB spill + router)"]
  Proxy --> EngineA["Engine A: Silent MV3 Extension (127.0.0.1 bridge, 0 popup)"]
  Proxy --> EngineB["Engine B: cua-driver (--no-overlay + Background-First + Focus-Restore + Shell_TrayWnd 0x88)"]
  EngineA <-->|"Auto handoff (native OS dialogs / occluded DOM)"| EngineB
```

### Windows 11 关键工程防错机制

- **静默 Engine A（`extension/` + `src/bg-bridge-hub.mjs`）**：通过 `127.0.0.1` 回环桥接通信，鉴权密钥存放在仓库外的 `%LOCALAPPDATA%\cua-fast-win11\bridge-secret.json`（同步写入已被 `.gitignore` 忽略的 `extension/bridge-config.json`），零弹窗执行标签页切换、受控输入框输入与 `runPipeline` 连续动作。
- **Engine B（`cua-driver --no-overlay`）与任务栏置顶保护**：以 `--no-overlay` 启动 `cua-driver`；解除窗口遮挡时优先使用 `SetForegroundWindow`（仅在必要时回退 `SwitchToThisWindow(..., false)`），显式隐藏残留 `Cua.AgentCursorOverlay` 窗口，并校验恢复 `Shell_TrayWnd` 的 `WS_EX_TOPMOST`（`0x88`）状态，防止操作最大化浏览器后底部任务栏消失。
- **双向纯图标配对与精确收口**：通过 `isPureIcon` 将无字 SVG 图标链接与相邻文字兄弟链接合并，并通过 `exactOut` 精确标签收口消除正文干扰串导致的假歧义，同时防止把邻近 `<input>` 的 `.course-card` 误判为搜索框图标。
- **超限结果自动落盘（`>8.5 KB`）**：超长无障碍树或页面文本自动无损写入 `%LOCALAPPDATA%\cua-driver\spills\`，仅向模型返回精简摘要与路径以便按行范围精确读取。

## 运行前提（Windows 11）

- **操作系统**：Windows 11
- **Node.js**：`>= 20.0.0`
- **浏览器**：Google Chrome 或 Microsoft Edge（支持加载已解压的 MV3 扩展）
- **原生驱动**：位于 `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe` 的 `cua-driver`

## 快速安装

在仓库根目录执行安装脚本：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

`install.ps1` 执行步骤：
1. 检查 `node -v` 是否满足 `>= 20.0.0`。
2. 检查 `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe`，缺失且用户确认后以 `-NoAutoStart -NoConnect -NoTest` 静默安装并执行 `cua-driver telemetry disable`（可传 `-SkipCuaInstall` 跳过）。
3. 运行 `npm run setup`（即 `node scripts/setup-extension.mjs`），生成本地桥接密钥及 `extension/bridge-config.json`。
4. 输出在 `chrome://extensions` 或 `edge://extensions` 开启开发者模式并加载已解压扩展（`extension\`）的操作指引。
5. 自动生成可直接粘贴的 Antigravity、Claude Code / Claude Desktop、Cursor 与 Codex CLI MCP 配置片段。

手动配置模板见 [mcp_config.template.json](./mcp_config.template.json)（将 `<PATH_TO_REPO>` 替换为本地仓库路径；如需授权 Engine B 原生 UIA 接管已登录的日常 Chrome/Edge Profile，请保留 `"--grant", "existing-profile"` 参数），Antigravity 插件清单见 [plugin.json](./plugin.json)。

## 验证与确定性压测门户

### 1. 自动化验证套件（4 层 QA 质量体系）

```powershell
npm test
npm run test:json
npm run test:e2e
```

执行 [tests/run_suite.mjs](./tests/run_suite.mjs) 中的 **39 项 L1-L3 自动化用例**（外加 `tests/live_win11_e2e.mjs` 提供的 L4 真机交互测试）。完整 4 层测试金字塔、5 项 Windows 11 桌面硬不变量（`INV-MIN` / `INV-FOC` / `INV-TRAY` / `INV-OVL` / `INV-CLEAN`）、Engine A 与 Engine B 弹窗边界矩阵及 14 项真机缺陷回归台账见 [docs/TEST_SPECIFICATION.md](./docs/TEST_SPECIFICATION.md)：
- **L1（`TC-L1-01`..`TC-L1-23`）**：`skills/fast-web-ui-click/scripts/fast_click_helper.mjs --self-test`（目标解析、`isPureIcon`、toggle/expand 可点击性、`exactOut`、脚本 Lint 与流水线生成）
- **L2（`TC-L2-01`..`TC-L2-08`）**：`tests/test_bridge_hub.mjs`、`127.0.0.1:17321` 鉴权隔离、MV3 零横幅与睡眠标签唤醒周期及 Win32 焦点/任务栏防护
- **L3（`TC-L3-01`..`TC-L3-08`）**：`tests/test_proxy_router.mjs`、前 6 工具 Schema 预算、`>8.5 KB` 落盘代理、配置一致性、压测门户标题一致性与 `scripts/sanitize_audit.mjs`（纯 Windows 11 开源合规校验）

**前台弹窗边界说明**：**Engine A**（`mode="extension"` 或 `http(s)://` 页面默认 `auto`）纯后台执行，**保证 0 弹窗、0 抢占焦点**（最小化状态下同样可用）；**Engine B**（仅在显式 `mode="uia"`、原生 `<input type="file">` 文件选择窗或 `edge://` / `chrome://` 系统页面触发）在必要时短促唤醒窗口并在结束后立即还原调用方焦点与任务栏置顶。

### 2. 确定性 SPA 压力测试门户

```powershell
npm run bench:server
```

启动 [bench/portal_server.mjs](./bench/portal_server.mjs)（监听 `http://127.0.0.1:18924/`），托管 [bench/spa-portal.html](./bench/spa-portal.html)，`GET /health` 返回 `{"ok":true,"title":"cua-fast-win11 Benchmark Portal"}`。

该门户复现 4 类确定性 Windows 11 自动化复杂场景：
1. **正文干扰串 + 纯图标/文字拆分导航**：首页 Hero 正文故意包含 `"请点击右上角「进入学堂」进入课程工作台"`，顶部 `.nav-entry` 拆分为纯 SVG 图标链接 `#entryIcon` 与文字链接 `#entryText`（`进入学堂`），路由至 `#/workspace`。
2. **标准 ARIA 选项卡**：`我教的课` 与 `我听的课`（`role="tab"`，`aria-selected`）。
3. **受控搜索框邻接课程卡片**：`<input class="search-box">` 与 `.course-card`（`role="listitem"`，含 `面向对象程序设计（Java）` 等卡片）直接同级邻接，用于检验 `isPureIcon` 兄弟安全边界。
4. **课程详情与原生文件弹窗移交**：点击进入 `#/course/java-101` 并切换到 `教学日志`，展示 `主讲教师：张教授`、`最新进度：第 12 周 · 接口与多态`，并提供 `<input id="homeworkFile" type="file" aria-label="上传实验报告" />` 供 Engine A 向 Engine B 原生 Windows 11 文件选择器移交测试。

### 3. Windows 11 真机 E2E 实测数据（`bench/VERIFIED_DUAL_ENGINE_E2E.json`）

在 Windows 11 交互桌面上，先通过 Win32 `SW_MINIMIZE` 将浏览器窗口完全最小化到任务栏，再实测 `node tests/live_win11_e2e.mjs`：

| 验证维度 | 实测结果 |
|---|---|
| **Schema 瘦身（`tools/list`）** | 共 `64` 个工具，前 6 个高频工具 Schema 合计 `8,678 B`（`run_browser_pipeline` 置首） |
| **Engine A（最小化静默 1-Call 8 步闭环）** | 外层 `514 ms` / 内核 `510 ms`，`remainedMinimized: true`，`focusStolen: false`，`trayExHex: "0x88"`，`overlayCount: 0` |
| **混合边界移交（`<input type="file">`）** | 秒级拦截并返回 `fallbackToUia: true`、`reason: "file_dialog_requires_uia"`，浏览器保持最小化不卡死 |
| **Engine B（Win11 UIA 兜底 3 步闭环）** | `uia-background-first`（内核 `1,406 ms` / 外层 `2,597 ms`，按钮点击走纯后台 `background`），`focusRestoredExact: true`，`trayExHex: "0x88"`，`overlayCount: 0` |

## 开源许可

[MIT](./LICENSE)
