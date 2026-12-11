#!/usr/bin/env node
/**
 * Atomic 7-client synchronization & drift checker for cua-fast-win11 (Windows 11 only).
 * Usage:
 *   node scripts/sync_clients.mjs --apply
 *   node scripts/sync_clients.mjs --check
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const HOME = os.homedir();
const LOCAL_APP_DATA = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
const NODE_EXE = process.execPath;

const INSTALLED_PLUGIN_ROOT = path.join(HOME, ".gemini", "config", "plugins", "cua-driver");
const INSTALLED_DIST_DIR = path.join(INSTALLED_PLUGIN_ROOT, "dist");
const INSTALLED_EXT_DIR = path.join(INSTALLED_PLUGIN_ROOT, "extension");
const INSTALLED_PROXY_PATH = path.join(INSTALLED_DIST_DIR, "mcp-spill-proxy.mjs");
const INSTALLED_RULES_PATH = path.join(INSTALLED_PLUGIN_ROOT, "rules", "AGENTS.md");
const INSTALLED_MCP_CFG_PATH = path.join(INSTALLED_PLUGIN_ROOT, "mcp_config.json");

const REPO_SKILL_DIR = path.join(REPO_ROOT, "skills", "fast-web-ui-click");
const REPO_RULES_PATH = path.join(REPO_ROOT, "rules", "AGENTS.md");
const REPO_SRC_DIR = path.join(REPO_ROOT, "src");
const REPO_EXT_DIR = path.join(REPO_ROOT, "extension");

const MARKER_START = "<!-- cua-fast-win11:start -->";
const MARKER_END = "<!-- cua-fast-win11:end -->";
const WB_SECTION_11 = "## 11. 固定尾注";

function sha256Buf(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function hasUtf8Bom(buf) {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

function assertValidUtf8NoBom(filePath) {
  const buf = fs.readFileSync(filePath);
  if (hasUtf8Bom(buf)) {
    throw new Error(`UTF-8 BOM forbidden: ${filePath}`);
  }
  new TextDecoder("utf-8", { fatal: true }).decode(buf);
  return buf;
}

function normalizeEolTo(text, preferCrlf) {
  const lf = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  return preferCrlf ? lf.replace(/\n/g, "\r\n") : lf;
}

function yamlSingleQuote(val) {
  return `'${String(val).replace(/'/g, "''")}'`;
}

function tomlString(val) {
  const s = String(val);
  return s.includes("'") ? JSON.stringify(s) : `'${s}'`;
}

function readJsonNoBom(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
}

function readOptionalText(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
}

function collectSkillFiles(baseDir, relPrefix = "") {
  const out = [];
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(baseDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSkillFiles(full, rel));
    } else if (!entry.name.includes(".bak")) {
      out.push({ rel, srcPath: full });
    }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

function upsertManagedSection(existingText, innerBody) {
  const preferCrlf = existingText.includes("\r\n");
  const norm = existingText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const block = `${MARKER_START}\n${innerBody.trimEnd()}\n${MARKER_END}`;
  const re = new RegExp(`${MARKER_START}[\\s\\S]*?${MARKER_END}`, "m");
  let next;
  if (re.test(norm)) {
    next = norm.replace(re, block);
  } else {
    const trimmed = norm.replace(/\s+$/, "");
    next = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }
  return normalizeEolTo(next, preferCrlf);
}

function upsertWorkBuddyPolicySection(existingText, innerBody) {
  const clean = existingText.replace(/^\uFEFF/, "");
  const idxCloseClean = clean.lastIndexOf("</content_policy>");
  if (idxCloseClean === -1 || !clean.trimEnd().endsWith("</content_policy>")) {
    throw new Error("WorkBuddy policy structure check failed (missing closing </content_policy>)");
  }
  const m11 = /^## 11\. 固定尾注[^\r\n]*$/m.exec(clean);
  if (!m11 || !(m11.index < idxCloseClean)) {
    throw new Error("WorkBuddy policy structure check failed (missing §11 before </content_policy>)");
  }
  const idx11Clean = m11.index;
  const rawPrefix = clean.slice(0, idx11Clean);
  const tailRawFrom11 = clean.slice(idx11Clean);
  const preferCrlf = rawPrefix.includes("\r\n");
  const prefixLf = rawPrefix.replace(/\r\n/g, "\n");

  const m10 = /^## 10\.(?!\d)/m.exec(prefixLf);
  const idx105 = prefixLf.indexOf("## 10.5");
  if (!m10 || idx105 === -1 || !(m10.index < idx105)) {
    throw new Error("WorkBuddy policy structure check failed (missing §10 / §10.5 before §11)");
  }

  const before11 = prefixLf
    .replace(new RegExp(`\\n*${MARKER_START}[\\s\\S]*?${MARKER_END}\\n*`, "g"), "\n\n")
    .replace(/\s+$/, "");
  const block = `${MARKER_START}\n${innerBody.trimEnd()}\n${MARKER_END}`;
  const updatedPrefix = normalizeEolTo(`${before11}\n\n${block}\n\n`, preferCrlf);
  return `${updatedPrefix}${tailRawFrom11}`;
}

function buildDshBlock() {
  return [
    "## Windows 11 极速浏览器控制 (cua_browser / cua-fast-win11)",
    "- Web 页面（`http(s)://`）多步操作与文件上传优先调用 `mcp__cua_browser__run_browser_pipeline`（`--browser-only --lazy-child`，`focusStolen: false`，`4 MB` 分块直传，仅支持 Windows 11）。",
    "- 文件上传严禁点击原生文件选择框，传 `{ action: \"upload_file\", query, filePath }`；严禁启动 CDP `--autoConnect`（Chrome 144+ 会弹确认框）。",
    `- 技能与选择器详情见 \`~/.dsh/skills/fast-web-ui-click/SKILL.md\`。`,
  ].join("\n");
}

function buildWorkBuddyBlock() {
  return [
    "## 10.6 Windows 11 零抢焦极速浏览器与 UIA 路由 (cua-fast-win11)",
    "- Web 页面（`http(s)://`）与文件上传优先调用 MCP `cua-driver` 的 `run_browser_pipeline`（`--compact --lazy-child`，仅暴露 6 个紧凑工具，按需才拉起原生 `cua-driver.exe`，`O(N)` 索引 + 批处理融合，`focusStolen: false`）。",
    "- 上传文件传 `{ action: \"upload_file\", query, filePath }` 走本地 `:17321/api/staged-file` 静默注入；禁止点击文件框触发 OS 对话框或使用 CDP `--autoConnect`；禁止 `bring_to_front` 与 HTML `<input>` 上调用 `set_value`（仅限地址栏 `view_1012`/`view_1017`）。",
    "- Chromium 被遮挡返回 `totalElements < 55` 且无 `RootWebArea` 时在 `run_script` 首行加 `/* @unocclude:<hwnd> */`；超过 `8,500 B` 文本溢出至 `%LOCALAPPDATA%/cua-driver/spills/`，按需 `read_file` 分片读取。",
  ].join("\n");
}

function buildStandardClientBlock(clientLabel) {
  return [
    `## Windows 11 Zero-Focus Browser & UIA Routing (${clientLabel} · cua-fast-win11 v2.0)`,
    "- Prefer `cua-driver` `run_browser_pipeline` (`--compact --lazy-child`, 6 eager schemas, `0` UIA child spawn until native fallback) for `http(s)://` browser steps and `upload_file` (`4 MB` chunked `:17321/api/staged-file`, `focusStolen: false`).",
    "- Never use CDP `--autoConnect` on Windows 11 (Chrome 144+ modal); never call `bring_to_front` in `run_script` or `set_value` on HTML `<input>` (omnibox `view_1012`/`view_1017` only); pass `/* @unocclude:<hwnd> */` when Chromium occlusion hides DOM.",
    "- Non-image tool responses `> 8,500` UTF-8 bytes spill losslessly to `%LOCALAPPDATA%/cua-driver/spills/`; read exact line ranges instead of re-running.",
  ].join("\n");
}

function transformDshRootCordis(rawText) {
  const preferCrlf = rawText.includes("\r\n");
  const lf = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const entry = [
    "    - id: mcp-cua-browser",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    "        serverName: cua_browser",
    "        transport: stdio",
    `        command: ${yamlSingleQuote(NODE_EXE)}`,
    "        args:",
    `          - ${yamlSingleQuote(INSTALLED_PROXY_PATH)}`,
    "          - '--browser-only'",
    "          - '--lazy-child'",
    "          - '--no-overlay'",
    "          - '--grant'",
    "          - 'existing-profile'",
  ].join("\n");

  const startMark = "# cua-fast-win11:start";
  const endMark = "# cua-fast-win11:end";
  const wrapped = `${startMark}\n${entry}\n${endMark}`;

  let next = lf.replace(new RegExp(`\\n*${startMark}[\\s\\S]*?${endMark}\\n*`, "gm"), "\n");
  next = next.replace(/\n[ \t]*- id: mcp-cua-browser(?=[ \t]*(?:\n|$))[\s\S]*?(?=\n[ \t]{0,4}- |\n-|$(?![\s\S]))/g, "");
  next = next.trimEnd();

  const insertIdx = next.indexOf("- insert:");
  if (insertIdx === -1) {
    next = `- insert:\n${wrapped}\n${next}`;
  } else {
    const browseBlockMatch = /(\n[ \t]*- id: browse[\s\S]*?)(?=\n[ \t]{0,4}- |\n-|$(?![\s\S]))/.exec(next);
    if (browseBlockMatch) {
      const matchedTrimmed = browseBlockMatch[0].replace(/\s+$/, "");
      const insertAt = browseBlockMatch.index + browseBlockMatch[0].length;
      next = `${next.slice(0, browseBlockMatch.index)}${matchedTrimmed}\n${wrapped}${next.slice(insertAt)}`;
    } else {
      const lineEnd = next.indexOf("\n", insertIdx);
      const pos = lineEnd === -1 ? next.length : lineEnd;
      next = `${next.slice(0, pos)}\n${wrapped}${next.slice(pos)}`;
    }
  }
  if (!next.endsWith("\n")) next += "\n";
  return normalizeEolTo(next, preferCrlf);
}

function repairDshProfileCordis(rawText) {
  const preferCrlf = rawText.includes("\r\n");
  const lf = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  let next = lf.replace(/^([ \t]*)config:\/\/n\s+([A-Za-z0-9_-]+:\s*.+)$/gm, "$1config:\n$1  $2");
  if (!next.endsWith("\n")) next += "\n";
  return normalizeEolTo(next, preferCrlf);
}

function extractDshServerNames(ymlText) {
  const out = [];
  const re = /^\s*serverName:\s*([^\s#]+)/gm;
  let m;
  while ((m = re.exec(ymlText)) !== null) {
    out.push(m[1].replace(/^['"]|['"]$/g, ""));
  }
  return out;
}

function validateDshYamlFiles({ rootYml, desktopYml, webYml }) {
  for (const [label, text] of [
    ["root cordis.patch.yml", rootYml],
    ["desktop cordis.patch.yml", desktopYml],
    ["web cordis.patch.yml", webYml],
  ]) {
    if (/config:\/\/n/m.test(text)) {
      throw new Error(`Malformed 'config://n' YAML found in ${label}`);
    }
    for (const line of text.split(/\r?\n/)) {
      if (/\t/.test(line)) {
        throw new Error(`Tab indentation forbidden in ${label}`);
      }
    }
  }
  const rootServers = extractDshServerNames(rootYml);
  const desktopServers = extractDshServerNames(desktopYml);
  const webServers = extractDshServerNames(webYml);
  if (!rootServers.includes("cua_browser")) {
    throw new Error("DSH root cordis.patch.yml missing cua_browser serverName");
  }
  for (const [scopeName, combined] of [
    ["root+desktop", [...rootServers, ...desktopServers]],
    ["root+web", [...rootServers, ...webServers]],
  ]) {
    const seen = new Set();
    for (const name of combined) {
      if (seen.has(name)) {
        throw new Error(`Duplicate DSH serverName "${name}" in ${scopeName}`);
      }
      seen.add(name);
    }
  }
  return { rootServers, desktopServers, webServers };
}

export function updateCodexToml(rawText) {
  const preferCrlf = rawText.includes("\r\n");
  const lf = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const desiredHeader = [
    "[mcp_servers.cua-driver]",
    "args = [",
    `    ${tomlString(INSTALLED_PROXY_PATH)},`,
    "    '--compact',",
    "    '--lazy-child',",
    "    '--no-overlay',",
    "    '--grant',",
    "    'existing-profile',",
    "]",
    `command = ${tomlString(NODE_EXE)}`,
  ];

  const extractExtraLines = (body) => {
    const lines = body.split("\n");
    const extra = [];
    let skippingArgs = false;
    let bracketDepth = 0;
    let quote = "";
    let escaped = false;
    const scanLine = (line) => {
      let delta = 0;
      const startedTopLevel = !quote;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote === '"""' || quote === "'''") {
          if (quote === '"""') {
            if (escaped) {
              escaped = false;
            } else if (ch === "\\") {
              escaped = true;
            } else if (line.startsWith('"""', i)) {
              quote = "";
              i += 2;
            }
          } else if (line.startsWith("'''", i)) {
            quote = "";
            i += 2;
          }
          continue;
        }
        if (quote === '"') {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            quote = "";
          }
          continue;
        }
        if (quote === "'") {
          if (ch === "'") quote = "";
          continue;
        }
        if (ch === "#") break;
        if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
          quote = line.slice(i, i + 3);
          i += 2;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "[") {
          delta += 1;
        } else if (ch === "]") {
          delta -= 1;
        }
      }
      if (quote === '"' || quote === "'") {
        quote = "";
        escaped = false;
      }
      return { delta, startedTopLevel };
    };
    for (const line of lines) {
      if (skippingArgs) {
        const { delta } = scanLine(line);
        bracketDepth += delta;
        if (bracketDepth <= 0 && !quote) {
          skippingArgs = false;
          bracketDepth = 0;
        }
        continue;
      }
      const inMultilineStr = quote === '"""' || quote === "'''";
      if (!inMultilineStr && /^\s*(?:command|"command"|'command'|args|"args"|'args')\s*=/.test(line)) {
        const eqIdx = line.indexOf("=");
        const rhs = eqIdx >= 0 ? line.slice(eqIdx + 1) : line;
        bracketDepth = scanLine(rhs).delta;
        if (bracketDepth > 0 || quote) skippingArgs = true;
        continue;
      }
      scanLine(line);
      extra.push(line);
    }
    while (extra.length > 0 && extra[0].trim() === "") extra.shift();
    while (extra.length > 0 && extra[extra.length - 1].trim() === "") extra.pop();
    return extra;
  };

  const hdrRe = /^[ \t]*\[mcp_servers\.(?:cua-driver|"cua-driver"|'cua-driver')\][^\S\n]*(?:#.*)?(?=\n|$)/m;
  const hdrMatch = hdrRe.exec(lf);
  let next;
  if (hdrMatch) {
    const afterHdr = hdrMatch.index + hdrMatch[0].length;
    const rest = lf.slice(afterHdr);
    const nextSecRel = rest.search(/\n[ \t]*\[/);
    const bodyWithLeadNl = nextSecRel === -1 ? rest : rest.slice(0, nextSecRel);
    const tail = nextSecRel === -1 ? "" : rest.slice(nextSecRel);
    const body = bodyWithLeadNl.startsWith("\n") ? bodyWithLeadNl.slice(1) : bodyWithLeadNl;
    const extra = extractExtraLines(body);
    const rebuilt = [...desiredHeader, ...extra].join("\n");
    const suffix = tail ? `\n${tail}` : "\n";
    next = `${lf.slice(0, hdrMatch.index)}${rebuilt}${suffix}`;
  } else {
    next = `${lf.trimEnd()}\n\n${desiredHeader.join("\n")}\n`;
  }
  return normalizeEolTo(next, preferCrlf);
}

function main() {
  const applyMode = process.argv.includes("--apply");
  const checkMode = process.argv.includes("--check") || !applyMode;

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupRoot = path.join(LOCAL_APP_DATA, "cua-fast-win11", "client-backups", timestamp);
  const backedUp = new Set();

  function backupOnce(targetPath) {
    const resolved = path.resolve(targetPath);
    if (backedUp.has(resolved) || !fs.existsSync(resolved)) return;
    const relSafe = resolved.replace(/[:\\]/g, "_");
    const dst = path.join(backupRoot, relSafe);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(resolved, dst);
    backedUp.add(resolved);
  }

  const operations = [];
  function queueTextFile(client, targetPath, desiredText, validator = null) {
    operations.push({ kind: "text", client, targetPath, desiredText, validator });
  }
  function queueBinaryFile(client, targetPath, srcPath) {
    const desiredBuf = fs.readFileSync(srcPath);
    operations.push({ kind: "binary", client, targetPath, desiredBuf, srcPath });
  }
  function queueSkillDir(client, targetSkillDir) {
    for (const sf of collectSkillFiles(REPO_SKILL_DIR)) {
      const dst = path.join(targetSkillDir, sf.rel);
      const buf = assertValidUtf8NoBom(sf.srcPath);
      operations.push({ kind: "binary", client, targetPath: dst, desiredBuf: buf, srcPath: sf.srcPath, noBom: true });
    }
  }

  // 1. Antigravity (~/.gemini/config)
  for (const name of fs.readdirSync(REPO_SRC_DIR)) {
    const src = path.join(REPO_SRC_DIR, name);
    if (fs.statSync(src).isFile()) {
      queueBinaryFile("antigravity", path.join(INSTALLED_DIST_DIR, name), src);
    }
  }
  for (const name of ["manifest.json", "background.js"]) {
    queueBinaryFile("antigravity", path.join(INSTALLED_EXT_DIR, name), path.join(REPO_EXT_DIR, name));
  }
  queueTextFile("antigravity", INSTALLED_RULES_PATH, fs.readFileSync(REPO_RULES_PATH, "utf8"));
  if (fs.existsSync(INSTALLED_MCP_CFG_PATH)) {
    const agyMcp = readJsonNoBom(INSTALLED_MCP_CFG_PATH);
    agyMcp.mcpServers = agyMcp.mcpServers || {};
    const existing = agyMcp.mcpServers["cua-driver"] || { command: "node", tools: {} };
    existing.args = [
      "${PLUGIN_ROOT}/dist/mcp-spill-proxy.mjs",
      "--lazy-child",
      "--no-overlay",
      "--grant",
      "existing-profile",
    ];
    agyMcp.mcpServers["cua-driver"] = existing;
    queueTextFile("antigravity", INSTALLED_MCP_CFG_PATH, JSON.stringify(agyMcp, null, 2) + "\n");
  }
  queueSkillDir("antigravity", path.join(HOME, ".gemini", "config", "skills", "fast-web-ui-click"));

  // 2. .agents (~/.agents/skills)
  queueSkillDir(".agents", path.join(HOME, ".agents", "skills", "fast-web-ui-click"));

  // 3. DSH (~/.dsh)
  const dshRootDir = path.join(HOME, ".dsh");
  const dshRootYmlPath = path.join(dshRootDir, "cordis.patch.yml");
  const dshDesktopYmlPath = path.join(dshRootDir, "profiles", "desktop", "cordis.patch.yml");
  const dshWebYmlPath = path.join(dshRootDir, "profiles", "web", "cordis.patch.yml");
  const nextDshRootYml = transformDshRootCordis(fs.readFileSync(dshRootYmlPath, "utf8"));
  const nextDshDesktopYml = repairDshProfileCordis(fs.readFileSync(dshDesktopYmlPath, "utf8"));
  const nextDshWebYml = repairDshProfileCordis(fs.readFileSync(dshWebYmlPath, "utf8"));
  const dshServers = validateDshYamlFiles({
    rootYml: nextDshRootYml,
    desktopYml: nextDshDesktopYml,
    webYml: nextDshWebYml,
  });
  queueTextFile("dsh", dshRootYmlPath, nextDshRootYml);
  queueTextFile("dsh", dshDesktopYmlPath, nextDshDesktopYml);
  queueTextFile("dsh", dshWebYmlPath, nextDshWebYml);
  queueSkillDir("dsh", path.join(dshRootDir, "skills", "fast-web-ui-click"));
  const dshAgentsPath = path.join(dshRootDir, "AGENTS.md");
  queueTextFile("dsh", dshAgentsPath, upsertManagedSection(readOptionalText(dshAgentsPath), buildDshBlock()));

  // 4. WorkBuddy (~/.workbuddy)
  const wbDir = path.join(HOME, ".workbuddy");
  const wbMcpPath = path.join(wbDir, "mcp.json");
  const wbMcp = readJsonNoBom(wbMcpPath);
  wbMcp.mcpServers = wbMcp.mcpServers || {};
  wbMcp.mcpServers["cua-driver"] = {
    command: NODE_EXE,
    args: [INSTALLED_PROXY_PATH, "--compact", "--lazy-child", "--no-overlay", "--grant", "existing-profile"],
  };
  queueTextFile("workbuddy", wbMcpPath, JSON.stringify(wbMcp, null, 2) + "\n");
  queueSkillDir("workbuddy", path.join(wbDir, "skills", "fast-web-ui-click"));
  for (const mdName of ["AGENTS.md", "CLAUDE.md"]) {
    const mdPath = path.join(wbDir, mdName);
    const origRaw = fs.readFileSync(mdPath, "utf8");
    const nextRaw = upsertWorkBuddyPolicySection(origRaw, buildWorkBuddyBlock());
    const origTail = origRaw.slice(origRaw.indexOf(WB_SECTION_11));
    const nextTail = nextRaw.slice(nextRaw.indexOf(WB_SECTION_11));
    if (origTail !== nextTail) {
      throw new Error(`WorkBuddy ${mdName} §11..tail invariant mutated`);
    }
    queueTextFile("workbuddy", mdPath, nextRaw);
  }

  // 5. Claude Code (~/.claude.json & ~/.claude)
  const claudeJsonPath = path.join(HOME, ".claude.json");
  const claudeJson = readJsonNoBom(claudeJsonPath);
  claudeJson.mcpServers = claudeJson.mcpServers || {};
  claudeJson.mcpServers["cua-driver"] = {
    type: "stdio",
    command: NODE_EXE,
    args: [INSTALLED_PROXY_PATH, "--compact", "--lazy-child", "--no-overlay", "--grant", "existing-profile"],
  };
  queueTextFile("claude", claudeJsonPath, JSON.stringify(claudeJson, null, 2) + "\n");
  queueSkillDir("claude", path.join(HOME, ".claude", "skills", "fast-web-ui-click"));
  const claudeMdPath = path.join(HOME, ".claude", "CLAUDE.md");
  queueTextFile(
    "claude",
    claudeMdPath,
    upsertManagedSection(readOptionalText(claudeMdPath), buildStandardClientBlock("Claude Code")),
  );

  // 6. Codex (~/.codex)
  const codexDir = path.join(HOME, ".codex");
  const codexTomlPath = path.join(codexDir, "config.toml");
  queueTextFile("codex", codexTomlPath, updateCodexToml(readOptionalText(codexTomlPath)));
  queueSkillDir("codex", path.join(codexDir, "skills", "fast-web-ui-click"));
  const codexAgentsPath = path.join(codexDir, "AGENTS.md");
  queueTextFile(
    "codex",
    codexAgentsPath,
    upsertManagedSection(readOptionalText(codexAgentsPath), buildStandardClientBlock("Codex")),
  );

  // 7. OpenCode (~/.config/opencode)
  const ocDir = path.join(HOME, ".config", "opencode");
  const ocJsonPath = path.join(ocDir, "opencode.json");
  const ocJson = readJsonNoBom(ocJsonPath);
  ocJson.mcp = ocJson.mcp || {};
  ocJson.mcp.servers = ocJson.mcp.servers || {};
  ocJson.mcp.servers["cua-driver"] = {
    type: "local",
    command: [NODE_EXE, INSTALLED_PROXY_PATH, "--compact", "--lazy-child", "--no-overlay", "--grant", "existing-profile"],
  };
  queueTextFile("opencode", ocJsonPath, JSON.stringify(ocJson, null, 2) + "\n");
  queueSkillDir("opencode", path.join(ocDir, "skills", "fast-web-ui-click"));
  const ocAgentsPath = path.join(ocDir, "AGENTS.md");
  queueTextFile(
    "opencode",
    ocAgentsPath,
    upsertManagedSection(readOptionalText(ocAgentsPath), buildStandardClientBlock("OpenCode")),
  );

  const clientStats = {};
  const mismatches = [];
  let changed = 0;

  const isUtf8TextTarget = (op) =>
    op.kind === "text" ||
    op.noBom === true ||
    /\.(?:mjs|js|cjs|json|md|txt|yml|yaml|toml|cs|html|css)$/i.test(op.targetPath);

  for (const op of operations) {
    clientStats[op.client] ||= { total: 0, updated: 0 };
    clientStats[op.client].total += 1;
    const desiredBuf = op.kind === "text" ? Buffer.from(op.desiredText.replace(/^\uFEFF/, ""), "utf8") : op.desiredBuf;
    const desiredHash = sha256Buf(desiredBuf);
    const curExists = fs.existsSync(op.targetPath);
    const curBuf = curExists ? fs.readFileSync(op.targetPath) : null;
    const isSynced = curBuf !== null && sha256Buf(curBuf) === desiredHash && !hasUtf8Bom(curBuf);

    if (applyMode) {
      if (!isSynced) {
        backupOnce(op.targetPath);
        fs.mkdirSync(path.dirname(op.targetPath), { recursive: true });
        const tmpPath = `${op.targetPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
        fs.writeFileSync(tmpPath, desiredBuf);
        fs.renameSync(tmpPath, op.targetPath);
        changed += 1;
        clientStats[op.client].updated += 1;
      }
      if (isUtf8TextTarget(op)) assertValidUtf8NoBom(op.targetPath);
    } else if (checkMode && !isSynced) {
      mismatches.push({
        client: op.client,
        path: op.targetPath,
        reason: curExists ? (hasUtf8Bom(curBuf) ? "has_utf8_bom" : "content_drift") : "missing",
      });
    } else if (checkMode) {
      if (isUtf8TextTarget(op)) assertValidUtf8NoBom(op.targetPath);
    }
  }

  if (applyMode || mismatches.length === 0) {
    // Re-validate disk DSH YAML and WorkBuddy anchors after write/check
    validateDshYamlFiles({
      rootYml: fs.readFileSync(dshRootYmlPath, "utf8"),
      desktopYml: fs.readFileSync(dshDesktopYmlPath, "utf8"),
      webYml: fs.readFileSync(dshWebYmlPath, "utf8"),
    });
    for (const mdName of ["AGENTS.md", "CLAUDE.md"]) {
      const txt = fs.readFileSync(path.join(wbDir, mdName), "utf8");
      if (!txt.includes("## 10.6") || !txt.includes(WB_SECTION_11) || !txt.trimEnd().endsWith("</content_policy>")) {
        throw new Error(`Post-sync WorkBuddy ${mdName} integrity check failed`);
      }
    }
  }

  const out = {
    ok: mismatches.length === 0,
    mode: applyMode ? "apply" : "check",
    clientsSynced: Object.keys(clientStats),
    totalFiles: operations.length,
    changedFiles: changed,
    backupRoot: changed > 0 ? backupRoot : null,
    dshServers,
    clientStats,
    mismatches,
  };
  console.log(JSON.stringify(out, null, 2));
  if (!out.ok) process.exitCode = 1;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
