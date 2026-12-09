# cua-fast-win11

专为 **Windows 11** 上的 **Google Antigravity（反重力）** 打造（同时兼容标准 Windows 11 MCP 客户端）：融合静默 Manifest V3 扩展（**Engine A**：零弹窗、零抢焦点）与 `cua-driver --no-overlay` 原生 UIA（**Engine B**），支持单次调用 `run_browser_pipeline`、Top-6 高频 Schema 瘦身与 `>8.5 KB` 响应落盘（配合 Antigravity `0 ms` 内置 `read_file` 按行读取）。

[English](./README.md) | **简体中文** | [速度提升实测](#架构与速度提升实测) | [QA 测试规范](./docs/TEST_SPECIFICATION.md) | [高速点击 Skill](./skills/fast-web-ui-click/SKILL.md) | [更新日志](./CHANGELOG.md)

## 仓库索引

| 路径 | 职责 |
|---|---|
| [`install.ps1`](./install.ps1) | Windows 11 一键安装脚本与 MCP 配置片段生成器 |
| [`mcp_config.template.json`](./mcp_config.template.json) · [`plugin.json`](./plugin.json) | Google Antigravity 插件清单（`6` 个高频 `eager` + `58` 个按需懒加载）与 MCP 模板（`--no-overlay --grant existing-profile`） |
| [`rules/AGENTS.md`](./rules/AGENTS.md) | Windows 11 Antigravity 双引擎路由、落盘卫生与防 CDP 调试弹窗规范 |
| [`src/mcp-spill-proxy.mjs`](./src/mcp-spill-proxy.mjs) | 双引擎调度路由（`run_browser_pipeline`）、Top-6 Schema 瘦身、`>8.5 KB` 落盘代理 |
| [`src/bg-bridge-hub.mjs`](./src/bg-bridge-hub.mjs) | `127.0.0.1:17321` 鉴权 HTTP + RFC-6455 WS 回环中心（多浏览器/多 Profile `browser` + `tabId` 故障转移、`/api/reload`） |
| [`src/win32-guard.mjs`](./src/win32-guard.mjs) | Win32 `AttachThreadInput` 遮挡唤醒、精确 `HWND` 焦点还原与 `Shell_TrayWnd` `0x88` 防护 |
| [`src/contracts.mjs`](./src/contracts.mjs) | 11 个 `STEP_ACTIONS` 动作契约与 `%LOCALAPPDATA%` 本地密钥读写 |
| [`extension/`](./extension/manifest.json) | 静默 MV3 扩展（**Engine A**）：零弹窗 DOM 流水线、`read_fields`、Combobox/OAuth 解析、`reload_extension` 热重载 |
| [`skills/fast-web-ui-click/`](./skills/fast-web-ui-click/SKILL.md) | Antigravity Skill、`isPureIcon` / `exactOut` 目标解析、脚本 Lint 与流水线生成器（`fast_click_helper.mjs`） |
| [`docs/TEST_SPECIFICATION.md`](./docs/TEST_SPECIFICATION.md) | 4 层 QA 体系、5 项 Win11 桌面不变量（`INV-*`）与 18 项真机缺陷回归台账 |
| [`tests/`](./tests/run_suite.mjs) | 40 项 L1–L3 自动化验证套件（支持 `--json`）与真机交互 E2E（`live_win11_e2e.mjs`） |
| [`bench/`](./bench/spa-portal.html) | `127.0.0.1:18924` 确定性 SPA 压测门户与实测基准 JSON |
| [`scripts/`](./scripts/setup-extension.mjs) | 本地密钥初始化（`setup-extension.mjs`）、独立常驻网桥（`run-bridge-hub.mjs`）与隐私/纯 Win11 审计（`sanitize_audit.mjs`） |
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
3. **接入 Google Antigravity（或兼容的 Windows 11 MCP 客户端）**：安装 [plugin.json](./plugin.json) 或复制 [mcp_config.template.json](./mcp_config.template.json)（替换 `<PATH_TO_REPO>`；通过 `tools.*.eager: true` 保护 Antigravity KV 缓存，超限 `>8.5 KB` 落盘后由 `0 ms` 内置 `read_file` 分片读取；若授权 Engine B 接管已登录 Profile，保留 `"--grant", "existing-profile"`）。

## 使用说明（`run_browser_pipeline`）

单次工具调用完成多步闭环：

```json
{
  "name": "run_browser_pipeline",
  "arguments": {
    "mode": "auto",
    "steps": [
      { "action": "open_url", "url": "https://example.com/", "newTab": true },
      { "action": "type", "query": "search", "text": "Windows 11 UIA", "pressEnter": true },
      { "action": "wait_text", "pattern": "UI Automation", "timeoutMs": 6000 },
      { "action": "read_text", "key": "summary", "maxChars": 400 },
      { "action": "close_tab" }
    ]
  }
}
```

- **11 个流水线动作**：`open_url`（`newTab`）、`switch_tab`、`click`（`rolePrefer`、`allowMultiple`）、`type`（`pressEnter`）、`press_key`、`wait_text`、`read_text`、`read_fields`、`sleep`、`close_tab`（`urlPattern`）、`native_uia`。支持按 `browser`（`"chrome"` | `"edge"`）+ `tabId` 在多浏览器与多 Chrome Profile 间精确故障转移。
- **前后台弹窗边界**：
  - **Engine A（`mode="extension"` 或 `http(s)://` 默认 `auto`）**：**0 弹窗、0 抢焦点**（浏览器最小化或被遮挡时仍稳定运行；规避 Chrome 144+ CDP `--autoConnect` 每次强制授权弹窗）。
  - **Engine B（`mode="uia"` 或 `<input type="file">`、`edge://`、`chrome://` 自动移交）**：仅在必须操作 Win32 原生对话框或系统页时短促唤醒窗口，并在完成后立即还原调用方 `HWND` 与任务栏置顶（`0x88`）。

## 架构与速度提升实测

```mermaid
flowchart LR
  Agent["Google Antigravity / MCP 客户端"] --> Proxy["mcp-spill-proxy.mjs (>8.5 KB 落盘 + 路由)"]
  Proxy -->|"http(s):// DOM 零弹窗"| EngineA["Engine A: 静默 MV3 扩展 (127.0.0.1:17321)"]
  Proxy -->|"原生文件窗 / mode='uia'"| EngineB["Engine B: cua-driver (--no-overlay + 焦点还原 + 0x88)"]
```

Windows 11 真机实测对比（[VERIFIED_DUAL_ENGINE_E2E.json](./bench/VERIFIED_DUAL_ENGINE_E2E.json)、Engine B `fastExt` 与个人 Edge 实测）：

| 方案路径 | 可控 SPA 门户 | 已登录个人浏览器 | 弹窗 / 焦点影响 | 实测提速倍数 |
|---|---|---|---|---|
| **内置 CDP 浏览器代理** | `212.64 s` 超时（被远程调试弹窗阻塞） | 不适用（无调试端口） | 调试弹窗卡死 | 基线失败 |
| **多轮 Playwright / 原生 UIA** | `105.94 s`（纯页面操作 `42.01 s` / 8 次调用） | `194.03 s` 阻断（`@click` 失灵 + 前台锁） | 需抢焦点 / 卡死 | 基线（`1×`） |
| **多轮 UIA 子代理（`v2`）** | 外层 `249.11 s`（内核 `12.31 s`） | 外层 `186.86 s`（内核 `6.89 s`） | 多轮读图 / 解遮挡 | 大模型往返税高 |
| **`cua-fast-win11` Engine B（1-Call `fastExt` UIA）** | 外层 `20.21 s` / stdio **`10.14 s`**（仅发 `504 B`） | 外层 `41.11 s` / 内核 **`3.09 s`**（`133 ms` 单读） | 短促唤醒后精确还原 `HWND` 与任务栏（`0x88`） | 较 `v2` 快 **`12.3×`**（纯页面较 Playwright 快 **`5.4×`**） |
| **`cua-fast-win11` Engine A（静默 MV3 最小化）** | **`0.51 s`**（内核 `510 ms` / 外层 `514 ms`，8 步） | **`0.98 s`** 检索关闭 / **`3.80 s`** 生产控制台闭环 | **0 弹窗、0 抢焦点** | 较 UIA 快 **`20×`** · 较 `v2` 快 **`49×`** · 较 Playwright 快 **`82×–206×`** |

在 **Google Antigravity** 下提速核心原因：
- **1-Call 折叠**：把 8–12 轮模型往返与审查税压缩为单次 `run_browser_pipeline` 调用（`Top-6` 高频 Schema 仅 `8,678 B`，在保留 `64` 个工具能力的同时锁住 KV 缓存）。
- **零截图 DOM 后台直通**：Engine A 在扩展后台静默执行点击、输入、等待、读文本与关闭临时标签；仅系统文件弹窗或 `mode="uia"` 才由 Engine B 短暂接管并归还焦点。
- **`>8.5 KB` 落盘配合 `0 ms` 切片读**：超长无障碍树无损写入磁盘，避免大模型上下文膨胀导致的 TTFT 飙升。

## 验证与开源许可

```powershell
npm test             # 运行 40 项 L1-L3 QA 用例（解析器/回环桥/路由落盘/合规审计）
npm run test:json    # 输出结构化 JSON 测试报告
npm run test:e2e     # 运行 Windows 11 桌面与浏览器真机 E2E
npm run hub          # 启动独立常驻 127.0.0.1:17321 静默扩展回环网桥守护
npm run bench:server # 启动确定性 SPA 压测门户（http://127.0.0.1:18924/）
npm run audit        # 开源脱敏、零二进制与纯 Windows 11 合规审查
```

[MIT](./LICENSE)
