# cua-fast-win11

**cua-fast-win11** 是面向 **Codex、Google Antigravity（反重力）、Claude Code、OpenCode、WorkBuddy 和 DeepSeek DSH** 的 Windows 11 MCP 服务。如果你想让 Codex 操作浏览器、填写表单或读取结果，同时继续使用桌面，它可以在已连接的 Chrome 或 Edge 配置里后台批量执行网页步骤，遇到原生窗口时也能交给 Windows UI Automation。

[English](./README.md) | **简体中文** | [客户端接入](#快速开始windows-11) | [同类工具对比](#与成熟项目的对比) | [速度实测](#架构与速度实测) | [QA 测试规范](./docs/TEST_SPECIFICATION.md) | [高速点击 Skill](./skills/fast-web-ui-click/SKILL.md) | [更新日志](./CHANGELOG.md)

## 解决什么问题

- **一个网页任务要来回调用很多次。** 打开列表、筛选、进入详情并读取结果，可以合在一次 `run_browser_pipeline` 调用里。扩展按网页标签和控件角色定位，省去逐步截图。
- **网页自动化打断桌面工作。** 已连接的 Chrome 或 Edge 配置可以在后台操作页面和上传普通网页文件。需要精确指定标签页时可以传 `tabId`。只允许扩展路径时可以明确使用 `mode="extension"`。
- **网页流程走到系统窗口时容易中断。** 同一个 MCP 服务可以切到 Windows UI Automation，优先尝试后台操作，需要前台输入时再尝试恢复原有焦点。
- **大型界面快照占用上下文。** 紧凑模式缩小初始工具定义，超过 8,500 字节的非图片响应可落盘并按需读取。

## 与成熟项目的对比

| 工具 | 适合的任务 |
|---|---|
| Playwright MCP | 通用网页自动化与测试。支持结构化无障碍快照，扩展也能连接现有浏览器会话并支持后台操作。 |
| pywinauto | 用 Python 编写 Windows 桌面控件自动化脚本和测试，支持 Win32 和 UI Automation。 |
| cua-fast-win11 | 让 Windows 11 上的 AI 客户端把已连接浏览器里的多步操作合成一次调用，并通过同一个 MCP 服务操控原生窗口。 |

[Playwright MCP](https://github.com/microsoft/playwright-mcp) · [Playwright 浏览器扩展](https://github.com/microsoft/playwright/blob/main/packages/extension/README.md) · [pywinauto](https://github.com/pywinauto/pywinauto)

## 仓库索引

| 路径 | 职责 |
|---|---|
| [`install.ps1`](./install.ps1) | Windows 11 一键安装脚本与 MCP 配置片段生成器 |
| [`mcp_config.template.json`](./mcp_config.template.json) · [`plugin.json`](./plugin.json) | Google Antigravity 插件清单（`6` 个高频 `eager` + `58` 个按需懒加载）与 MCP 模板（`--no-overlay --grant existing-profile`） |
| [`rules/AGENTS.md`](./rules/AGENTS.md) | Windows 11 Antigravity 双引擎路由、落盘卫生与防 CDP 调试弹窗规范 |
| [`src/mcp-spill-proxy.mjs`](./src/mcp-spill-proxy.mjs) | 双引擎调度路由（`run_browser_pipeline`）、`--browser-only`（`625 B`）/ `--compact`（`3,429 B`）Schema 瘦身、`--lazy-child`、`>8.5 KB` 落盘代理 |
| [`src/bg-bridge-hub.mjs`](./src/bg-bridge-hub.mjs) | `127.0.0.1:17321` 鉴权 HTTP + RFC-6455 WS 回环中心（多浏览器/多 Profile `browser` + `tabId` 故障转移、`4 MB` `/api/staged-file`、`/api/reload`） |
| [`src/win32-guard.mjs`](./src/win32-guard.mjs) · [`src/win32-guard.cs`](./src/win32-guard.cs) | 常驻 C# 5.0 命名管道 Win32 守护（`0.26–3.5 ms` 热探针）、`AttachThreadInput` 遮挡唤醒、`HWND`/鼠标还原与 `Shell_TrayWnd` `0x88` 防护 |
| [`src/contracts.mjs`](./src/contracts.mjs) | 12 个 `STEP_ACTIONS` 动作契约（含 `upload_file`）与 `%LOCALAPPDATA%` 本地密钥读写 |
| [`extension/`](./extension/manifest.json) | 静默 MV3 扩展（**Engine A**）：`O(N)` DOM 索引器、单 IPC `pageExecBatch`、`upload_file`（`DataTransfer`）、`read_fields`、`reload_extension` 热重载 |
| [`skills/fast-web-ui-click/`](./skills/fast-web-ui-click/SKILL.md) | Antigravity Skill、`isPureIcon` / `exactOut` 目标解析、脚本 Lint 与流水线生成器（`fast_click_helper.mjs`） |
| [`docs/TEST_SPECIFICATION.md`](./docs/TEST_SPECIFICATION.md) | 4 层 QA 体系（`43` 项 L1–L3 用例）、5 项 Win11 桌面不变量（`INV-*`）与 18 项真机缺陷回归台账 |
| [`tests/`](./tests/run_suite.mjs) | 43 项 L1–L3 自动化验证套件（`--json`）、随机种子不变量与 DOM 基准（`test_properties_and_bench.mjs`）及真机交互 E2E（`live_win11_e2e.mjs`） |
| [`bench/`](./bench/spa-portal.html) | `127.0.0.1:18924` 确定性 SPA 压测门户与实测基准 JSON |
| [`scripts/`](./scripts/setup-extension.mjs) | 本地密钥初始化（`setup-extension.mjs`）、独立常驻网桥（`run-bridge-hub.mjs`）、客户端与共享技能同步（`sync_clients.mjs`）与隐私/纯 Win11 审计（`sanitize_audit.mjs`） |
| [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) | GitHub Actions `windows-latest`（Node 20 & 22）持续集成 |
| [`CHANGELOG.md`](./CHANGELOG.md) · [`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`SECURITY.md`](./SECURITY.md) | 版本记录、PR 门禁（`npm test`）与 `127.0.0.1` 安全边界说明 |

## 快速开始（Windows 11）

**环境要求**：Windows 11、Node.js `>= 20.0.0`、Google Chrome 或 Microsoft Edge、`%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe`。

1. **安装并生成本地回环密钥**（`install.ps1` 自动以 `-NoAutoStart -NoConnect -NoTest` 安装 `cua-driver`；已有驱动可加 `-SkipCuaInstall`）：
   ```powershell
   git clone https://github.com/4444wjt/cua-fast-win11.git
   cd cua-fast-win11
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```
2. **加载一次已解压扩展**：在 `chrome://extensions` 或 `edge://extensions` 开启 **开发人员模式** -> **加载解压缩的扩展** -> 选择仓库内的 `extension` 目录。
3. **接入客户端。** Codex 可在仓库目录运行下面的命令。Antigravity 可以加载插件清单或使用 JSON 模板。Claude Code、OpenCode、WorkBuddy、DeepSeek DSH 可以用各自的 MCP 配置连接同一个本地 stdio 服务。

   ```powershell
   $proxy = (Resolve-Path '.\src\mcp-spill-proxy.mjs').Path
   codex mcp add cua-fast-win11 -- node $proxy --compact --lazy-child --no-overlay
   codex mcp list
   ```

注册后新开一个 Codex 会话。如果希望 Windows 原生回退接管已有登录状态的浏览器配置，可以给服务追加 `--grant existing-profile`。安装脚本也会输出 Codex TOML 和 JSON 配置示例。[Codex MCP 官方文档](https://developers.openai.com/codex/mcp) · [Antigravity 插件清单](./plugin.json) · [MCP 配置模板](./mcp_config.template.json)

快速路径需要目标浏览器配置里的扩展已经连接。该路径面向 Chrome 和 Edge，也在 Chromium 的隔离测试窗口验证过。其他基于 Chromium 的浏览器表现可能不同。AdsPower SunBrowser 的一次实测没有接通扩展，使用了 Windows 前台点击。

## 使用说明（`run_browser_pipeline`）

运行 `npm run bench:server` 启动本地示例，然后在已连接的浏览器配置里打开 `http://127.0.0.1:18924/`。下面的流水线可以一次调用打开课程日志并读取内容。

```json
{
  "name": "run_browser_pipeline",
  "arguments": {
    "mode": "extension",
    "urlPattern": "127.0.0.1:18924",
    "steps": [
      {"action": "open_url", "url": "http://127.0.0.1:18924/"},
      {"action": "click", "query": "进入学堂"},
      {"action": "click", "query": "我听的课"},
      {"action": "type", "query": "搜索课程", "text": "Java"},
      {"action": "click", "query": "面向对象程序设计（Java）"},
      {"action": "click", "query": "教学日志"},
      {"action": "wait_text", "pattern": "张教授"},
      {"action": "read_text", "key": "logText"}
    ]
  }
}
```

- **12 个流水线动作**：`open_url`（`newTab`）、`switch_tab`、`click`（`rolePrefer`、`allowMultiple`）、`type`（`pressEnter`）、`press_key`、`wait_text`、`read_text`、`read_fields`、`sleep`、`close_tab`（`urlPattern`）、`native_uia`、`upload_file`（`query`、`filePath`，`4 MB` 分块直传 `DataTransfer`）。模式参数：`--browser-only`（`625 B`，DSH `cua_browser`）、`--compact`（`3,429 B`）、`--lazy-child`（Engine A 零 `cua-driver.exe` 派生）。支持按 `browser`（`"chrome"` | `"edge"`）+ `tabId` 在多浏览器与多 Chrome Profile 间精确故障转移。
- **前后台弹窗边界**：
  - **Engine A（`mode="extension"` 或 `http(s)://` 默认 `auto`）**：**0 弹窗、0 抢焦点**（浏览器最小化或被遮挡时仍稳定运行；规避 Chrome 144+ CDP `--autoConnect` 每次强制授权弹窗）。
  - **Engine B** 处理 Windows 原生界面和浏览器内部页面。可按需指定 `mode="uia"` 或添加 `native_uia` 步骤。普通网页上传控件使用 `upload_file`。在 `auto` 模式下用普通点击拉起原生文件选择器，需要显式设置 `allowUiaFallback`。

## 架构与速度实测

```mermaid
flowchart LR
  Agent["Codex / Antigravity / 其他 MCP 客户端"] --> Proxy["mcp-spill-proxy.mjs (>8.5 KB 落盘 + 路由)"]
  Proxy -->|"http(s):// DOM 零弹窗"| EngineA["Engine A: 静默 MV3 扩展 (127.0.0.1:17321)"]
  Proxy -->|"原生文件窗 / mode='uia'"| EngineB["Engine B: cua-driver (--no-overlay + 焦点还原 + 0x88)"]
```

v2.0.0 的 Windows 11 发布检查使用独立 Chromium 配置和本地测试页。下表记录该环境下的工具执行耗时。

| 测试 | 实测结果 |
|---|---|
| 后台网页流水线 | **167 毫秒**完成 8 步，包括打开页面、点击、输入、等待和读取 |
| 最小化窗口 | 调用开始前和结束后浏览器都处于最小化，两次检查时的前台窗口一致 |
| Windows 原生回退 | **1,020 毫秒**完成 3 步测试，并恢复前台焦点 |

两条路径的测试步骤不同。当前数据不足以判断相对 Playwright 或 pywinauto 的速度。[Windows 11 真机测试结果](./bench/VERIFIED_DUAL_ENGINE_E2E.json)

## 验证与开源许可

```powershell
npm test             # 运行 43 项 L1-L3 QA 用例（解析器/管道守护/不变量 I1-I4/回环桥/路由落盘/合规审计）
npm run test:json    # 输出结构化 JSON 测试报告
npm run test:e2e     # 运行 Windows 11 桌面与浏览器真机 E2E
npm run sync         # 检查已配置客户端及 .agents 共享技能目录是否一致
npm run hub          # 启动独立常驻 127.0.0.1:17321 静默扩展回环网桥守护
npm run bench:server # 启动确定性 SPA 压测门户（http://127.0.0.1:18924/）
npm run audit        # 开源脱敏、零二进制与纯 Windows 11 合规审查
```

[MIT](./LICENSE)
