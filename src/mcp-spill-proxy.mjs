import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getBridgePort, getBridgeStateDir } from "./contracts.mjs";
import {
  probeDesktopStateSync,
  restoreForegroundAndHealTraySync,
  unoccludeHwndSync,
} from "./win32-guard.mjs";

const MAX_INLINE_FRAME_BYTES = 8500;
const SPILL_MAX_FILES = 20;
const SPILL_FILE_RE = /^cua-spill-(\d+)-[^\\/]+\.(?:txt|json)$/;
const CHILD_RPC_TIMEOUT_MS = 45000;
const PROXY_VERSION = "2.0.0";
const PARENT_ONLY_FLAG_RE = /^--(browser-only|compact|lazy-child|eager-child)(?:=(.*))?$/i;

const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);

export function negotiateMcpProtocolVersion(requested) {
  const v = typeof requested === "string" ? requested.trim() : "";
  if (!v) return "2024-11-05";
  if (SUPPORTED_MCP_PROTOCOL_VERSIONS.has(v)) return v;
  return v > "2025-11-25" ? "2025-11-25" : "2024-11-05";
}

export const EAGER_TOOL_ORDER = [
  "run_browser_pipeline",
  "list_windows",
  "get_window_state",
  "verify_state",
  "run_steps",
  "run_script",
];

/**
 * Proxy-provided dual-engine browser tool (< 650 B schema, DSH JSON-Schema subset safe).
 * Routes to Engine A (zero-focus WebSocket extension) or falls back to Engine B
 * (Win11 UIA background-first + focus restore + taskbar heal).
 */
export const RUN_BROWSER_PIPELINE_TOOL = {
  name: "run_browser_pipeline",
  description:
    "Run Chrome/Edge steps + upload_file via zero-focus MV3 or UIA.",
  inputSchema: {
    type: "object",
    required: ["steps"],
    additionalProperties: true,
    properties: {
      steps: { type: "array", items: { type: "object" } },
      mode: { type: "string", enum: ["auto", "extension", "uia"] },
      browser: { type: "string", enum: ["chrome", "edge"] },
      urlPattern: { type: "string" },
      tabId: { type: "integer" },
      windowTitle: { type: "string" },
      pid: { type: "integer" },
      window_id: { type: "integer" },
      backgroundFirst: { type: "boolean" },
      restoreFocus: { type: "boolean" },
      allowHrefFallback: { type: "boolean" },
    },
  },
};

export const COMPACT_EAGER_TOOLS = [
  RUN_BROWSER_PIPELINE_TOOL,
  {
    name: "list_windows",
    description: "List windows (pid, window_id HWND, app_name, title, bounds, minimized).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        app: { type: "string", description: "App filter." },
        on_screen_only: { type: "boolean", description: "Visible only." },
        pid: { type: "integer", description: "PID filter." },
        session: { type: "string", description: "Session." },
      },
    },
  },
  {
    name: "get_window_state",
    description: "Inspect UIA tree (row [N] -> element_token) + optional screenshot.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        pid: { type: "integer", description: "Target PID." },
        window_id: { type: "integer", description: "Target HWND." },
        query: { type: "string", description: "Filter (a|b)." },
        include_accessibility_tree: { type: "boolean", description: "Walk UIA tree." },
        include_screenshot: { type: "boolean", description: "Capture PNG." },
        max_elements: { type: "integer", description: "Max UIA nodes." },
        since: { type: "string", description: "snapshot_id or latest." },
        full_output: { type: "boolean", description: "Bypass 8.5KB spill." },
      },
    },
  },
  {
    name: "verify_state",
    description: "Verify 1-8 AND predicates on one window.",
    inputSchema: {
      type: "object",
      required: ["expect"],
      additionalProperties: true,
      properties: {
        expect: { type: "object", additionalProperties: true, description: "1-8 AND predicates." },
        pid: { type: "integer", description: "Target PID." },
        window_id: { type: "integer", description: "Target HWND." },
        timeout_ms: { type: "integer", description: "Wait ms (5000)." },
        include_screenshot: { type: "boolean", description: "Final PNG." },
      },
    },
  },
  {
    name: "run_steps",
    description: "Run 1-64 UI steps in order with optional wait_for/expect/observe.",
    inputSchema: {
      type: "object",
      required: ["steps"],
      additionalProperties: true,
      properties: {
        steps: {
          type: "array",
          items: { type: "object", additionalProperties: true },
          description: "Ordered steps.",
        },
        pid: { type: "integer", description: "Default PID." },
        window_id: { type: "integer", description: "Default HWND." },
        app: { type: "string", description: "Default app." },
        window: { type: "string", description: "Title filter." },
        delivery_mode: { type: "string", description: "Delivery mode." },
        foreground_fallback: { type: "boolean", description: "Foreground fallback." },
      },
    },
  },
  {
    name: "run_script",
    description:
      "Run async JS (`await`, `return` JSON) using `cua` (`fastExt.*` auto-injected; `/* @unocclude:<hwnd> */`).",
    inputSchema: {
      type: "object",
      required: ["script"],
      additionalProperties: false,
      properties: {
        script: { type: "string", description: "Async JS returning JSON." },
        max_calls: { type: "integer", description: "Max calls (100)." },
        timeout_ms: { type: "integer", description: "Wall limit ms (30000)." },
        session: { type: "string", description: "Session." },
      },
    },
  },
];

function parseBoolFlagVal(raw) {
  if (raw === undefined || raw === "") return true;
  const norm = String(raw).trim().toLowerCase();
  return !(norm === "0" || norm === "false" || norm === "no" || norm === "off");
}

export function parseProxyModeFlags(argv = process.argv.slice(2)) {
  let browserOnly = false;
  let compact = false;
  let explicitLazy = null;
  let eagerChild = false;
  for (const arg of Array.isArray(argv) ? argv : []) {
    const m = PARENT_ONLY_FLAG_RE.exec(String(arg || ""));
    if (!m) continue;
    const name = m[1].toLowerCase();
    const val = parseBoolFlagVal(m[2]);
    if (name === "browser-only") browserOnly = val;
    else if (name === "compact") compact = val;
    else if (name === "lazy-child") explicitLazy = val;
    else if (name === "eager-child") eagerChild = val;
  }
  const toolMode = browserOnly ? "browser-only" : compact ? "compact" : "full";
  const lazyChild = eagerChild ? false : explicitLazy !== null ? explicitLazy : toolMode !== "full";
  return { toolMode, lazyChild, browserOnly, compact, eagerChild };
}

/**
 * Concise description overrides for the 5 child eager tools.
 * Preserves every inputSchema property key, type, required, enum, and constraint verbatim.
 */
const EAGER_SCHEMA_DIET = {
  list_windows: {
    description:
      "List windows (pid, window_id HWND, app_name, title, bounds, z_index, is_on_screen, minimized). Filter by app/pid.",
    props: {
      app: "App name filter.",
      on_screen_only: "On-screen only (default false).",
      pid: "PID filter.",
      session: "Session label.",
    },
  },
  get_window_state: {
    description:
      'Walk window UIA tree (markdown, max_elements:250, depth<=25) + screenshot. Row [N] -> element_token <snapshot_id>:N. Use query/since:"latest"/include_screenshot:false/include_accessibility_tree:false. Click screenshot_frame px. window_id must belong to pid.',
    props: {
      capture_mode: "Deprecated.",
      display_only: "Preview only; keeps snapshot.",
      full_output: "Bypass spill & full tree (false).",
      include_accessibility_tree: "Walk UIA tree (default true).",
      include_screenshot: "Include screenshot (default true).",
      max_depth: "Max depth (default 25).",
      max_dimension: "Legacy max px cap.",
      max_elements: "Max nodes (default 250; 5000 w/ query/full_output).",
      max_image_dimension: "Screenshot long-edge px (0=native).",
      pid: "Target PID.",
      query: "Case-insensitive filter (`a|b`).",
      screenshot_out_file: "Save PNG to path.",
      session: "Session label.",
      since: 'snapshot_id or "latest" for diff.',
      timeout_ms: "Budget ms (default 1000).",
      tree_format: '"markdown" (default), "elements", or "both".',
      verbose: "Include _note (false).",
      window_id: "HWND belonging to pid.",
    },
  },
  verify_state: {
    description:
      "Verify 1-8 AND predicates on one window -> satisfied/unsatisfied/unknown.",
    props: {
      expect: "1-8 AND predicates.",
      "expect.element.exists": "Assert >=1 match (false rejected).",
      include_screenshot: "Include final screenshot.",
      pid: "Target PID.",
      session: "Session label.",
      stable_samples: "Stable matches needed (2).",
      timeout_ms: "Wait ms (default 5000).",
      window_id: "Target HWND.",
    },
  },
  run_steps: {
    description:
      "Run 1-64 UI steps in order, stopping on first error; add observe:{} for diff. Format: {tool,args} or {<tool>:args} + optional wait_for/expect. Inherits top-level pid/window_id/app/window/delivery_mode. Target via element_token or {role,name,nth?,app?,window?}. Max 60s.",
    props: {
      app: "Default app.",
      delay_ms: "Step delay ms (0).",
      delivery_mode: "Default delivery_mode.",
      foreground_fallback: "Retry foreground on refusal (false).",
      observe: "End get_window_state opts ({} = diff, no screenshot).",
      pid: "Default PID.",
      session: "Session label.",
      steps: "1-64 ordered steps or checks.",
      "steps.args": "Tool args or {role,name,nth?,app?,window?}.",
      "steps.expect": "1-4 post-checks.",
      "steps.timeout_ms": "Target wait ms (3000).",
      "steps.tool": "Action tool.",
      "steps.wait_for": "Pre-check.",
      window: "Default title filter.",
      window_id: "Default HWND.",
    },
  },
  run_script: {
    description:
      "Run sandboxed async JS (`await`, `return` JSON) using `cua` (`fastExt.runPipeline/clickSmart/typeText/openUrl/readMainText` auto-injected on `fastExt.`; `/* @unocclude:<hwnd> */` wakes Chrome/Edge). Target: {role,name,nth?}|token|row|[x,y].",
    props: {
      max_calls: "Max calls (default 100).",
      script: "Async JS body returning JSON.",
      session: "Session label.",
      timeout_ms: "Wall limit ms (default 30000).",
    },
  },
};

const UNOCCLUDE_DIRECTIVE_RE = /\/\*\s*@unocclude:(\d+)\s*\*\//;
const FAST_EXT_USED_RE = /\bfastExt\s*(?:\?\.|\.|\[)/;
const FOREGROUND_SCRIPT_RE = /["'`]foreground["'`]|\bforeground_fallback\b|@restore-focus/i;
const FOREGROUND_DIRECT_TOOLS = new Set([
  "click",
  "double_click",
  "right_click",
  "drag",
  "move_cursor",
  "press_key",
  "hotkey",
  "type_text",
  "set_value",
  "scroll",
  "run_steps",
]);

export function shouldAutoRestoreFocus(toolName, args) {
  if (!args || typeof args !== "object") return false;
  if (toolName === "run_script" && typeof args.script === "string") {
    if (args.script.includes("@no-restore-focus")) return false;
    return (
      UNOCCLUDE_DIRECTIVE_RE.test(args.script) ||
      FAST_EXT_USED_RE.test(args.script) ||
      FOREGROUND_SCRIPT_RE.test(args.script)
    );
  }
  if (FOREGROUND_DIRECT_TOOLS.has(toolName)) {
    if (String(args.delivery_mode || "").toLowerCase() === "foreground") return true;
    if (Boolean(args.foreground_fallback)) return true;
    if (toolName === "run_steps" && Array.isArray(args.steps)) {
      return /["']foreground["']|"foreground_fallback"\s*:\s*true/i.test(JSON.stringify(args.steps));
    }
  }
  return false;
}

export const FAST_EXT_PRELUDE = `
const fastExt = (() => {
  const CLICKABLE = new Set(["Group","Hyperlink","Button","ListItem","TabItem","MenuItem","RadioButton","CheckBox","TreeItem","SplitButton","ToggleButton","ComboBox","Edit"]);
  const NO_WALK = new Set(["Pane","Window","Document","ToolBar","ScrollBar"]);
  const POLL_MS = [60, 100, 160, 240];
  const BG_POLL_MS = [50, 90];
  function isOmniboxNode(n) {
    if (!n) return false;
    return n.id === "view_1012" || n.id === "view_1017";
  }
  function parseNodes(treeMarkdown) {
    const nodes = [], stack = [];
    for (const rawLine of String(treeMarkdown || "").split(/\\r?\\n/)) {
      const m = rawLine.match(/^(\\s*)-\\s+(?:\\[(\\d+)\\]\\s+)?([A-Za-z][A-Za-z0-9_]*)(?:\\s+"(.*?)"(?=\\s+\\[|$))?(.*)$/);
      if (!m) continue;
      const indent = m[1].length, tail = m[5] || "";
      const am = tail.match(/actions=\\[([^\\]]*)\\]/);
      const idm = tail.match(/\\bid=([^\\s\\]]+)/);
      const hm = tail.match(/\\bhelp="([^"]*)"/);
      const vm = tail.match(/\\bvalue="([^"]*)"/);
      const value = vm ? vm[1] : null;
      while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
      const parent = stack.length > 0 ? stack[stack.length - 1] : null;
      const n = {
        idx: nodes.length, parentIdx: parent ? parent.idx : null, indent,
        rowIndex: m[2] !== undefined ? Number(m[2]) : null,
        role: m[3], label: m[4] !== undefined ? m[4] : null,
        id: idm ? idm[1] : null, help: hm ? hm[1] : null, value,
        href: value && /^https?:\\/\\//i.test(value) ? value : null,
        actions: am ? am[1].split(",").map(s => s.trim()).filter(Boolean) : [],
        selected: /\\bselected=true\\b/.test(tail), enabled: !/\\benabled=false\\b/.test(tail),
        line: rawLine, children: []
      };
      nodes.push(n);
      if (parent) parent.children.push(n.idx);
      stack.push(n);
    }
    return nodes;
  }
  function isClickable(n) {
    if (!n || n.rowIndex === null) return false;
    if (n.actions.includes("invoke") || n.actions.includes("select") || n.actions.includes("toggle") || n.actions.includes("expand")) return true;
    if (n.actions.length === 1 && n.actions[0] === "text") return false;
    return CLICKABLE.has(n.role);
  }
  function descClickables(nodes, root) {
    const out = [], q = [...root.children];
    for (let qi = 0; qi < q.length; qi++) {
      const c = nodes[q[qi]]; if (!c) continue;
      if (isClickable(c)) out.push(c);
      for (let ci = 0; ci < c.children.length; ci++) q.push(c.children[ci]);
    }
    return out;
  }
  function matchNode(n, qLower, exact) {
    const fields = [n.label, n.id, n.help].filter(v => v !== null && v !== "");
    return fields.some(f => exact ? f.toLowerCase() === qLower : f.toLowerCase().includes(qLower));
  }
  function resolve(st, query, opts = {}) {
    const exact = Boolean(opts.exact), rolePrefer = opts.rolePrefer || null;
    const preferIcon = opts.preferIcon !== undefined ? Boolean(opts.preferIcon) : true;
    const excludeUrl = opts.excludeChromeUrl !== false;
    const qLower = String(query || "").trim().toLowerCase();
    const nodes = parseNodes(st.tree_markdown);
    const raw = [];
    for (const node of nodes) {
      if (excludeUrl && isOmniboxNode(node)) continue;
      if (NO_WALK.has(node.role) && node.rowIndex === null) continue;
      if (!matchNode(node, qLower, exact)) continue;
      let res = null, iconNode = null, textNode = null, href = node.href || null;
      if (node.rowIndex !== null && (isClickable(node) || node.role === rolePrefer)) {
        res = node;
        if (node.parentIdx !== null && (node.role === "Hyperlink" || node.role === "Button")) {
          const sibs = nodes[node.parentIdx].children.map(i => nodes[i]).filter(s => s.idx !== node.idx && isClickable(s));
          const isPureIcon = (s) => (!s.label || s.label === "") && s.role === node.role && s.children.every(ci => !nodes[ci].label || /^[\\ue000-\\uf8ff\\u200b]+$/.test(nodes[ci].label));
          const ic = sibs.find(s => isPureIcon(s) && ((node.href && s.href === node.href) || (!node.href && !s.href))) || sibs.find(s => isPureIcon(s) && !s.href && !node.href);
          if (ic) { iconNode = ic; textNode = node; }
        }
      } else {
        const desc = descClickables(nodes, node);
        if (node.rowIndex === null && desc.length > 0 && (node.role === "ListItem" || node.role === "Group")) {
          const md = desc.filter(d => matchNode(d, qLower, exact));
          const primary = md[0] || desc[0]; res = primary; href = primary.href || href;
          const ic = desc.find(d => (!d.label || d.label === "") && d.idx !== primary.idx && ((primary.href && d.href === primary.href) || (!primary.href && !d.href) || d === desc[0]));
          if (ic && ic.idx !== primary.idx) { iconNode = ic; textNode = primary; }
          else if (!primary.label) iconNode = primary;
        } else {
          let pIdx = node.parentIdx;
          while (pIdx !== null) {
            if (isClickable(nodes[pIdx])) { res = nodes[pIdx]; href = res.href || href; break; }
            pIdx = nodes[pIdx].parentIdx;
          }
          if (!res && node.rowIndex !== null) res = node;
        }
      }
      if (!res || res.rowIndex === null) continue;
      if (iconNode && !href) href = iconNode.href || null;
      if (textNode && !href) href = textNode.href || href;
      let pn = res, an = null;
      if (iconNode && textNode && iconNode.idx !== textNode.idx) {
        pn = preferIcon ? iconNode : textNode; an = preferIcon ? textNode : iconNode;
      }
      const token = st.snapshot_id + ":" + pn.rowIndex;
      const altToken = an ? st.snapshot_id + ":" + an.rowIndex : null;
      const iconToken = iconNode ? st.snapshot_id + ":" + iconNode.rowIndex : (!pn.label ? token : null);
      const dkey = (href && res.parentIdx !== null) ? ("p:" + res.parentIdx + "|h:" + href) : ("t:" + token);
      const score = (rolePrefer && (node.role === rolePrefer || pn.role === rolePrefer) ? 2 : 0) + ((node.label || "").toLowerCase() === qLower || (node.id || "").toLowerCase() === qLower ? 2 : 0) + (node.rowIndex !== null && isClickable(node) ? 1 : 0);
      raw.push({
        dkey, token, altToken, iconToken, href, rowIndex: pn.rowIndex, role: pn.role,
        matchedId: node.id || null,
        clickableTarget: isClickable(pn),
        label: (textNode && textNode.label) || node.label || pn.label || node.id || node.line.trim(),
        selected: Boolean(pn.selected || res.selected || node.selected), score
      });
    }
    const byK = new Map();
    for (const r of raw) {
      const p = byK.get(r.dkey);
      if (!p || r.score > p.score) byK.set(r.dkey, r);
      else if (p && !p.altToken && r.altToken) p.altToken = r.altToken;
    }
    let out = Array.from(byK.values()).map(({ dkey, ...rest }) => rest);
    if (rolePrefer) { const pf = out.filter(o => o.role === rolePrefer); if (pf.length > 0) out = pf; }
    const clickOnly = out.filter(o => o.clickableTarget);
    if (clickOnly.length > 0) out = clickOnly;
    const exactOut = out.filter(o => (o.label || "").toLowerCase() === qLower || (o.matchedId || "").toLowerCase() === qLower);
    if (exactOut.length > 0) out = exactOut;
    out.sort((a, b) => b.score - a.score);
    return out;
  }
  function snapInfo(st) {
    let addr = null, addrToken = null, docUrl = null, tabCount = 0, selectedTab = null, docEnabled = true, hasRootDoc = false, seenDoc = false;
    for (const line of String(st.tree_markdown || "").split(/\\r?\\n/)) {
      if (line.includes("id=view_1012") || line.includes("id=view_1017")) {
        const mv = line.match(/\\bvalue="([^"]*)"/); const mr = line.match(/\\[(\\d+)\\]/);
        if (mv) addr = mv[1]; if (mr) addrToken = st.snapshot_id + ":" + mr[1];
      } else if (!addrToken && /\\bEdit\\s+"[^"]*(?:Address and search bar|地址和搜索栏|Address)[^"]*"/i.test(line)) {
        const mv = line.match(/\\bvalue="([^"]*)"/); const mr = line.match(/\\[(\\d+)\\]/);
        if (mv && addr === null) addr = mv[1]; if (mr) addrToken = st.snapshot_id + ":" + mr[1];
      }
      if (line.includes("Document") && line.includes("id=RootWebArea")) {
        seenDoc = true;
        hasRootDoc = true;
        if (!docUrl) {
          const mv = line.match(/\\bvalue="([^"]*)"/); if (mv) docUrl = mv[1];
        }
        if (/\\benabled=false\\b/.test(line)) docEnabled = false;
      }
      if ((line.includes("TabItem") && line.includes("id=view_20")) || (!seenDoc && /\\bTabItem\\b/.test(line))) {
        tabCount++;
        if (/\\bselected=true\\b/.test(line)) {
          const mt = line.match(/TabItem\\s+"(.*?)"(?:\\s+\\[|$)/); if (mt) selectedTab = mt[1];
        }
      }
    }
    return { addr, addrToken, docUrl, tabCount, selectedTab, docEnabled, hasRootDoc, rev: st.ui_tree_revision };
  }
  function stateChanged(cur, pre, curSt, preRev) {
    return Boolean(
      (cur.addr && cur.addr !== pre.addr) ||
      (cur.docUrl && cur.docUrl !== pre.docUrl) ||
      cur.tabCount > pre.tabCount ||
      (cur.selectedTab && cur.selectedTab !== pre.selectedTab) ||
      (curSt && curSt.ui_tree_revision !== preRev)
    );
  }
  async function read(pid, wid, maxEl = 350) {
    return await cua.call("get_window_state", { pid, window_id: wid, include_screenshot: false, max_elements: maxEl, timeout_ms: 2500 });
  }
  async function dismissModal(pid, wid, st) {
    if (!st) st = await read(pid, wid, 200);
    const md = String(st.tree_markdown || "");
    if (!/Allow remote debugging|允许远程调试/i.test(md)) return st;
    const cancel = resolve(st, "Cancel", { rolePrefer: "Button", exact: true })[0] || resolve(st, "取消", { rolePrefer: "Button", exact: true })[0];
    if (!cancel) return st;
    await cua.call("click", { pid, window_id: wid, element_token: cancel.token, delivery_mode: "foreground" });
    await cua.sleep(150);
    return await read(pid, wid, 350);
  }
  async function openUrl(pid, wid, url, st) {
    st = await dismissModal(pid, wid, st);
    const info = snapInfo(st);
    let addrTok = info.addrToken;
    if (!addrTok) {
      const m = String(st.tree_markdown || "").match(/\\[(\\d+)\\]\\s+Edit\\s+"[^"]*(?:Address|地址和搜索栏)[^"]*"/i);
      if (m) addrTok = st.snapshot_id + ":" + m[1];
    }
    if (!addrTok) throw new Error("Omnibox (view_1012/view_1017) not found");
    await cua.call("set_value", { pid, window_id: wid, element_token: addrTok, value: url });
    await cua.call("press_key", { pid, window_id: wid, element_token: addrTok, key: "return", delivery_mode: "foreground" });
    const preRev = st.ui_tree_revision;
    for (const ms of [100, 160, 240, 300, 350, 400]) {
      await cua.sleep(ms);
      st = await read(pid, wid, 350);
      const si = snapInfo(st);
      if ((si.docUrl && si.docUrl !== info.docUrl) || (st.ui_tree_revision !== preRev && (st.total_element_count || 0) > 15)) break;
    }
    return st;
  }
  async function typeText(pid, wid, query, text, opts = {}) {
    let st = opts.st || await read(pid, wid, 350);
    const cands = resolve(st, query, { rolePrefer: "Edit", ...opts });
    if (cands.length === 0) throw new Error("Edit input not found: " + query);
    await cua.call("click", { pid, window_id: wid, element_token: cands[0].token, delivery_mode: "foreground" });
    await cua.call("hotkey", { pid, window_id: wid, keys: ["ctrl", "a"], delivery_mode: "foreground" });
    await cua.call("type_text", { pid, window_id: wid, text: String(text), delivery_mode: "foreground" });
    if (opts.pressEnter === true) {
      await cua.call("press_key", { pid, window_id: wid, key: "return", delivery_mode: "foreground" });
    }
    await cua.sleep(100);
    return await read(pid, wid, 350);
  }
  async function clickSmart(pid, wid, query, opts = {}) {
    let st = opts.st || await read(pid, wid, 450);
    st = await dismissModal(pid, wid, st);
    const cands = resolve(st, query, opts);
    if (cands.length === 0) throw new Error("Target not found: " + query);
    if (cands.length > 1 && !opts.allowMultiple) return { ambiguous: true, candidates: cands, state: st };
    const t = cands[0], pre = snapInfo(st), preRev = st.ui_tree_revision;
    const useBgFirst = opts.backgroundFirst !== false && !opts.deliveryMode;
    let cur = pre;
    if (useBgFirst) {
      let bgFailed = false;
      try {
        await cua.call("click", { pid, window_id: wid, element_token: t.token, delivery_mode: "background" });
      } catch {
        bgFailed = true;
      }
      if (!bgFailed) {
        for (const ms of BG_POLL_MS) {
          await cua.sleep(ms);
          st = await read(pid, wid, 400);
          cur = snapInfo(st);
          if (stateChanged(cur, pre, st, preRev)) {
            return { ambiguous: false, clicked: t, state: st, deliveryUsed: "background" };
          }
        }
      }
    }
    const fgMode = opts.deliveryMode || "foreground";
    const fgCand = useBgFirst ? (resolve(st, query, opts)[0] || t) : t;
    await cua.call("click", { pid, window_id: wid, element_token: fgCand.token, delivery_mode: fgMode });
    for (const ms of POLL_MS) {
      await cua.sleep(ms);
      st = await read(pid, wid, 400);
      cur = snapInfo(st);
      if (stateChanged(cur, pre, st, preRev)) break;
    }
    if (!stateChanged(cur, pre, st, preRev) && t.altToken) {
      const c2 = resolve(st, query, { ...opts, preferIcon: !(opts.preferIcon !== false) });
      if (c2[0]) {
        await cua.call("click", { pid, window_id: wid, element_token: c2[0].token, delivery_mode: fgMode });
        for (const ms of POLL_MS) {
          await cua.sleep(ms);
          st = await read(pid, wid, 400);
          cur = snapInfo(st);
          if (stateChanged(cur, pre, st, preRev)) break;
        }
      }
    }
    if (!stateChanged(cur, pre, st, preRev) && opts.allowHrefFallback !== false && t.href && cur.addrToken) {
      st = await openUrl(pid, wid, t.href, st);
      cur = snapInfo(st);
    }
    if (cur.addr && pre.addr && cur.addr !== pre.addr && cur.docUrl === pre.docUrl) {
      const rl = resolve(st, "Reload", { rolePrefer: "Button", exact: true })[0] || resolve(st, "重新加载", { rolePrefer: "Button", exact: true })[0];
      if (rl) {
        await cua.call("click", { pid, window_id: wid, element_token: rl.token, delivery_mode: "foreground" });
        for (const ms of [160, 240, 350, 400]) { await cua.sleep(ms); st = await read(pid, wid, 400); if (snapInfo(st).docUrl !== pre.docUrl) break; }
      }
    }
    return { ambiguous: false, clicked: t, state: st, deliveryUsed: fgMode };
  }
  function readMainText(st, maxChars = 1400) {
    const lines = String(st.tree_markdown || "").split(/\\r?\\n/);
    const idx = lines.findIndex(l => l.includes("RootWebArea"));
    const body = idx >= 0 ? lines.slice(idx + 1) : lines;
    const kept = [];
    for (const l of body) {
      if (l.includes("Tab search") || l.includes("标签页搜索")) break;
      const m = l.match(/(?:Text|Group|ListItem|RadioButton|TabItem|Button)\\s+"([^"]+)"/);
      if (m && m[1] && !/^[\\ue000-\\uf8ff\\u200b]+$/.test(m[1])) kept.push(m[1]);
    }
    return kept.join(" | ").slice(0, maxChars);
  }
  async function runPipeline(pid, wid, steps, opts = {}) {
    const tStart = Date.now(), stepLogs = [], reads = {};
    const bgFirst = opts.backgroundFirst !== false;
    const wins = await cua.listWindows({ pid });
    const win = wins.find(w => w.window_id === wid);
    if (!win) return { ok: false, reason: "window_not_found", pid, wid };
    if (win.minimized || (win.bounds && win.bounds.x <= -30000)) return { ok: false, reason: "window_minimized", pid, wid };
    let st = await read(pid, wid, 400);
    st = await dismissModal(pid, wid, st);
    const isChrom = /chrome|msedge/i.test(win.app_name || "");
    const si0 = snapInfo(st);
    const isBlank = /New Tab|新标签页|about:blank/i.test(si0.selectedTab || "");
    if (isChrom && !isBlank && !si0.docUrl && !si0.hasRootDoc && (st.total_element_count || 0) < 55) {
      return { ok: false, reason: "chromium_occluded_no_dom", pid, wid, totalElements: st.total_element_count };
    }
    for (let idx = 0; idx < steps.length; idx++) {
      const s = steps[idx], st0 = Date.now();
      let deliveryUsed = null;
      if (s.action === "open_url") {
        st = await openUrl(pid, wid, s.url, st);
      } else if (s.action === "switch_tab") {
        const curTab = resolve(st, s.query, { rolePrefer: "TabItem", exact: s.exact })[0];
        if (!curTab || !curTab.selected) {
          const res = await clickSmart(pid, wid, s.query, { st, rolePrefer: "TabItem", exact: s.exact, allowHrefFallback: false, backgroundFirst: bgFirst });
          if (res.ambiguous) return { ok: false, reason: "ambiguous_targets", step: idx, candidates: res.candidates };
          st = res.state;
          deliveryUsed = res.deliveryUsed;
        }
      } else if (s.action === "click") {
        const res = await clickSmart(pid, wid, s.query, { st, rolePrefer: s.rolePrefer, exact: s.exact, preferIcon: s.preferIcon, allowMultiple: s.allowMultiple, allowHrefFallback: opts.allowHrefFallback, backgroundFirst: bgFirst, deliveryMode: s.deliveryMode });
        if (res.ambiguous) return { ok: false, reason: "ambiguous_targets", step: idx, candidates: res.candidates };
        st = res.state;
        deliveryUsed = res.deliveryUsed;
      } else if (s.action === "type") {
        st = await typeText(pid, wid, s.query, s.text, { st, exact: s.exact, pressEnter: s.pressEnter });
        deliveryUsed = "foreground";
      } else if (s.action === "press_key") {
        const keyArg = (s.key && String(s.key).toLowerCase() === "enter") ? "return" : (s.key || "return");
        await cua.call("press_key", { pid, window_id: wid, key: keyArg, delivery_mode: "foreground" });
        await cua.sleep(100);
        st = await read(pid, wid, 400);
        deliveryUsed = "foreground";
      } else if (s.action === "wait_text") {
        const re = new RegExp(s.pattern || s.query, "i");
        for (const ms of [100, 160, 240, 300, 350, 450]) {
          if (re.test(st.tree_markdown || "")) break;
          await cua.sleep(ms);
          st = await read(pid, wid, 400);
        }
      } else if (s.action === "read_text") {
        reads[s.key || ("read_" + idx)] = readMainText(st, s.maxChars || 1400);
      } else if (s.action === "sleep") {
        await cua.sleep(s.ms || 200);
        st = await read(pid, wid, 400);
      } else if (s.action === "native_uia") {
        if (s.tool) {
          const toolArgs = { pid, window_id: s.windowId || s.window_id || wid, ...(s.args || {}) };
          if ((s.tool === "hotkey" || s.tool === "press_key") && !toolArgs.delivery_mode) toolArgs.delivery_mode = "foreground";
          await cua.call(s.tool, toolArgs);
          await cua.sleep(150);
          st = await read(pid, wid, 400);
          deliveryUsed = toolArgs.delivery_mode || "foreground";
        } else if (s.query && s.text !== undefined) {
          st = await typeText(pid, wid, s.query, s.text, { st, exact: s.exact });
          deliveryUsed = "foreground";
        } else if (s.query) {
          const res = await clickSmart(pid, wid, s.query, { st, rolePrefer: s.rolePrefer, exact: s.exact, allowHrefFallback: false, backgroundFirst: bgFirst, deliveryMode: s.deliveryMode });
          if (res.ambiguous) return { ok: false, reason: "ambiguous_targets", step: idx, candidates: res.candidates };
          st = res.state;
          deliveryUsed = res.deliveryUsed;
        } else {
          st = await read(pid, wid, 400);
        }
      }
      stepLogs.push({ idx, action: s.action, ms: Date.now() - st0, els: st.total_element_count, ...(deliveryUsed ? { deliveryUsed } : {}) });
    }
    const endSnap = snapInfo(st);
    return { ok: true, totalMs: Date.now() - tStart, steps: stepLogs, reads, finalAddr: endSnap.addr, finalDocUrl: endSnap.docUrl, windowTitle: st.window_title };
  }
  return { resolve, snapInfo, dismissModal, openUrl, typeText, clickSmart, readMainText, runPipeline };
})();
`;

let lastEpochMs = 0;

/** Generate a strictly monotonic timestamp so same-ms FIFO pruning stays deterministic. */
function nextEpochMs() {
  const now = Date.now();
  lastEpochMs = now > lastEpochMs ? now : lastEpochMs + 1;
  return lastEpochMs;
}

function getEnvCaseInsensitive(name) {
  if (process.env[name] !== undefined) return process.env[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

export function getDefaultCuaBin() {
  const override = getEnvCaseInsensitive("CUA_DRIVER_BIN")?.trim();
  if (override) return override;
  const localAppData =
    getEnvCaseInsensitive("LOCALAPPDATA")?.trim() ||
    path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe");
}

export function getSpawnArgs(argv = process.argv.slice(2)) {
  const rawTestArgs = getEnvCaseInsensitive("CUA_DRIVER_TEST_ARGS_JSON")?.trim();
  if (rawTestArgs) {
    const parsed = JSON.parse(rawTestArgs);
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) {
      throw new Error("CUA_DRIVER_TEST_ARGS_JSON must be a JSON array of strings");
    }
    return parsed;
  }
  const passArgs = (Array.isArray(argv) ? argv : []).filter((a) => !PARENT_ONLY_FLAG_RE.test(String(a || "")));
  const wantOverlay = getEnvCaseInsensitive("CUA_DRIVER_OVERLAY")?.trim() === "1";
  const hasOverlayFlag = passArgs.some((a) => a === "--no-overlay" || a.startsWith("--cursor"));
  return wantOverlay || hasOverlayFlag ? ["mcp", ...passArgs] : ["mcp", "--no-overlay", ...passArgs];
}

function getSpillDir() {
  const localAppData =
    getEnvCaseInsensitive("LOCALAPPDATA")?.trim() ||
    path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "cua-driver", "spills");
}

function getExtensionDir() {
  const override = getEnvCaseInsensitive("CUA_FAST_EXTENSION_DIR")?.trim();
  if (override) return path.resolve(override);
  const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "extension");
  try {
    if (fs.existsSync(candidate) && fs.lstatSync(candidate).isDirectory()) {
      return candidate;
    }
  } catch {}
  return null;
}

function makeMsgKey(id) {
  return `${typeof id}:${String(id)}`;
}

/** Recursively apply concise property descriptions without altering schema structure. */
function trimSchemaNode(node, propOverrides, prefix) {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((item) => trimSchemaNode(item, propOverrides, prefix));
  }
  const out = { ...node };
  if (prefix && Object.prototype.hasOwnProperty.call(propOverrides, prefix) && "description" in out) {
    out.description = propOverrides[prefix];
  }
  if (out.properties && typeof out.properties === "object") {
    const nextProps = {};
    for (const [key, val] of Object.entries(out.properties)) {
      const nextPrefix = prefix ? `${prefix}.${key}` : key;
      nextProps[key] = trimSchemaNode(val, propOverrides, nextPrefix);
    }
    out.properties = nextProps;
  }
  if (out.items !== undefined) {
    out.items = trimSchemaNode(out.items, propOverrides, prefix);
  }
  return out;
}

function applySchemaDiet(tool) {
  const diet = EAGER_SCHEMA_DIET[tool?.name];
  if (!diet) return tool;
  const { outputSchema: _droppedOutputSchema, ...rest } = tool;
  return {
    ...rest,
    description: diet.description,
    inputSchema: trimSchemaNode(tool.inputSchema, diet.props, ""),
  };
}

export function transformToolsListResult(result, toolMode = "full") {
  if (toolMode === "browser-only") {
    return { ...(result && typeof result === "object" ? result : {}), tools: [RUN_BROWSER_PIPELINE_TOOL] };
  }
  if (toolMode === "compact") {
    return { ...(result && typeof result === "object" ? result : {}), tools: COMPACT_EAGER_TOOLS };
  }
  const tools = Array.isArray(result?.tools) ? result.tools : [];
  const byName = new Map();
  for (const tool of tools) {
    if (tool && typeof tool.name === "string") {
      byName.set(tool.name, tool);
    }
  }
  const eagerSet = new Set(EAGER_TOOL_ORDER);
  const reordered = [];
  for (const name of EAGER_TOOL_ORDER) {
    if (name === "run_browser_pipeline") {
      reordered.push(RUN_BROWSER_PIPELINE_TOOL);
      continue;
    }
    const found = byName.get(name);
    if (found) reordered.push(applySchemaDiet(found));
  }
  for (const tool of tools) {
    if (!tool || !eagerSet.has(tool.name)) {
      reordered.push(tool);
    }
  }
  return { ...result, tools: reordered };
}

function ensureSafeSpillDir(spillDir) {
  fs.mkdirSync(spillDir, { recursive: true });
  const st = fs.lstatSync(spillDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Unsafe spill directory: ${spillDir}`);
  }
  return fs.realpathSync(spillDir);
}

/** Write spill payload atomically via temp file + rename and enforce <= 20 FIFO files. */
function writeSpillAndPrune(fullPayload, id) {
  const spillDir = ensureSafeSpillDir(getSpillDir());
  const epochMs = nextEpochMs();
  const safeId =
    String(id ?? "req")
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 32) || "req";

  let targetName = `cua-spill-${epochMs}-${safeId}.txt`;
  let targetPath = path.join(spillDir, targetName);
  if (fs.existsSync(targetPath)) {
    targetName = `cua-spill-${epochMs}-${safeId}-${crypto.randomBytes(2).toString("hex")}.txt`;
    targetPath = path.join(spillDir, targetName);
  }

  const tmpName = `.tmp-${process.pid}-${epochMs}-${crypto.randomBytes(4).toString("hex")}.txt`;
  const tmpPath = path.join(spillDir, tmpName);
  let fd;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, fullPayload, "utf8");
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }

  pruneSpillDir(spillDir, targetName);
  return targetPath;
}

function pruneSpillDir(spillDir, keepFileName) {
  let entries;
  try {
    entries = fs.readdirSync(spillDir);
  } catch {
    return;
  }
  const files = [];
  for (const name of entries) {
    const match = SPILL_FILE_RE.exec(name);
    if (!match) continue;
    const fullPath = path.join(spillDir, name);
    let st;
    try {
      st = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    files.push({
      name,
      fullPath,
      epochMs: Number(match[1]),
      mtimeMs: st.mtimeMs,
    });
  }
  if (files.length <= SPILL_MAX_FILES) return;
  files.sort((a, b) => {
    if (a.epochMs !== b.epochMs) return a.epochMs - b.epochMs;
    if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  let removeCount = files.length - SPILL_MAX_FILES;
  for (const item of files) {
    if (removeCount <= 0) break;
    if (item.name === keepFileName) continue;
    try {
      fs.unlinkSync(item.fullPath);
      removeCount--;
    } catch {}
  }
}

function buildLosslessPayload(result) {
  const parts = [];
  for (const block of result.content) {
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else {
      parts.push(JSON.stringify(block, null, 2));
    }
  }
  let fullPayload = parts.join("\n");
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    const scPretty = JSON.stringify(result.structuredContent, null, 2);
    const scCompact = JSON.stringify(result.structuredContent);
    if (
      scPretty &&
      scPretty !== "{}" &&
      scPretty !== "null" &&
      !fullPayload.includes(scPretty) &&
      !fullPayload.includes(scCompact)
    ) {
      fullPayload += `${fullPayload ? "\n\n" : ""}--- structuredContent ---\n${scPretty}`;
    }
  }
  return fullPayload;
}

/** Collect code-point end offsets up to maxUnits so binary search never splits surrogates. */
function collectCodePointBoundaries(text, maxUnits) {
  const limit = Math.min(text.length, maxUnits);
  const boundaries = [0];
  let i = 0;
  while (i < limit) {
    const code = text.charCodeAt(i);
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= text.length) break;
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        step = 2;
      } else {
        break;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      break;
    }
    if (i + step > limit) break;
    i += step;
    boundaries.push(i);
  }
  return boundaries;
}

export function maybeSpillToolResult(msg) {
  const serializedLen = Buffer.byteLength(JSON.stringify(msg) + "\n", "utf8");
  if (serializedLen <= MAX_INLINE_FRAME_BYTES) return msg;

  const fullPayload = buildLosslessPayload(msg.result);
  const spillPath = writeSpillAndPrune(fullPayload, msg.id);
  const spillPathForward = spillPath.replace(/\\/g, "/");
  const footer = `\nFull output saved: ${spillPathForward} (read line ranges via 0ms built-in read_file)`;

  const baseResult = { ...msg.result };
  delete baseResult.structuredContent;
  if (msg.result.structuredContent !== undefined && msg.result.structuredContent !== null) {
    const scBytes = Buffer.byteLength(JSON.stringify(msg.result.structuredContent), "utf8");
    if (scBytes <= 1500) {
      const probeMsg = {
        ...msg,
        result: {
          ...msg.result,
          content: [{ type: "text", text: footer }],
        },
      };
      if (Buffer.byteLength(JSON.stringify(probeMsg) + "\n", "utf8") <= MAX_INLINE_FRAME_BYTES - 3500) {
        baseResult.structuredContent = msg.result.structuredContent;
      }
    }
  }

  const buildMsg = (prefixText) => ({
    ...msg,
    result: {
      ...baseResult,
      content: [{ type: "text", text: `${prefixText}${footer}` }],
    },
  });

  // Binary search the longest valid code-point prefix whose JSON-RPC line fits <= 8500 UTF-8 bytes.
  const boundaries = collectCodePointBoundaries(fullPayload, MAX_INLINE_FRAME_BYTES);
  const emptyFrameBytes = Buffer.byteLength(JSON.stringify(buildMsg("")) + "\n", "utf8");
  const sliceBudget = MAX_INLINE_FRAME_BYTES - emptyFrameBytes;
  let lo = 0;
  let hi = boundaries.length - 1;
  let bestIdx = 0;
  if (sliceBudget > 0) {
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const escapedSliceBytes =
        Buffer.byteLength(JSON.stringify(fullPayload.slice(0, boundaries[mid])), "utf8") - 2;
      if (escapedSliceBytes <= sliceBudget) {
        bestIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }

  let outMsg = buildMsg(fullPayload.slice(0, boundaries[bestIdx]));
  while (bestIdx > 0 && Buffer.byteLength(JSON.stringify(outMsg) + "\n", "utf8") > MAX_INLINE_FRAME_BYTES) {
    bestIdx--;
    outMsg = buildMsg(fullPayload.slice(0, boundaries[bestIdx]));
  }
  if (Buffer.byteLength(JSON.stringify(outMsg) + "\n", "utf8") > MAX_INLINE_FRAME_BYTES) {
    delete baseResult.structuredContent;
    outMsg = buildMsg(fullPayload.slice(0, boundaries[bestIdx]));
    if (Buffer.byteLength(JSON.stringify(outMsg) + "\n", "utf8") > MAX_INLINE_FRAME_BYTES) {
      outMsg = buildMsg("");
    }
  }
  return outMsg;
}

/** Split raw Buffer stream on LF without breaking multi-byte UTF-8 sequences across chunks. */
function createLineBufferReader(stream, onLine, onClose) {
  let pending = Buffer.alloc(0);
  stream.on("data", (chunk) => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    let start = 0;
    while (true) {
      const nl = pending.indexOf(0x0a, start);
      if (nl === -1) break;
      let end = nl;
      if (end > start && pending[end - 1] === 0x0d) end--;
      const line = pending.subarray(start, end).toString("utf8");
      start = nl + 1;
      if (line.length > 0) onLine(line);
    }
    pending = start > 0 ? pending.subarray(start) : pending;
  });
  stream.on("end", () => {
    if (pending.length > 0) {
      const tail = pending[pending.length - 1] === 0x0d ? pending.subarray(0, -1) : pending;
      const line = tail.toString("utf8");
      pending = Buffer.alloc(0);
      if (line.length > 0) onLine(line);
    }
    if (onClose) onClose();
  });
}

function extractWindowsList(res) {
  if (!res || typeof res !== "object") return [];
  const sc = res.structuredContent;
  if (Array.isArray(sc)) return sc;
  if (sc && Array.isArray(sc.windows)) return sc.windows;
  const text = Array.isArray(res.content)
    ? res.content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n")
    : "";
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.windows)) return parsed.windows;
    } catch {}
  }
  return [];
}

function pickBrowserWindow(windows, { pid = 0, wid = 0, windowTitle = "", preferredApp = "" } = {}) {
  const list = Array.isArray(windows) ? windows : [];
  let candidates = list.filter((w) => w && typeof w === "object" && w.pid && w.window_id);
  if (pid > 0) candidates = candidates.filter((w) => w.pid === pid);
  if (wid > 0) candidates = candidates.filter((w) => w.window_id === wid);
  if (!pid && !wid) {
    candidates = candidates.filter((w) => /chrome|msedge/i.test(String(w.app_name || "")));
    if (preferredApp) {
      const prefRe = new RegExp(preferredApp, "i");
      const preferred = candidates.filter((w) => prefRe.test(String(w.app_name || "")));
      if (preferred.length > 0) candidates = preferred;
    }
  }
  candidates = candidates.filter(
    (w) => !w.minimized && !(w.bounds && Number(w.bounds.x) <= -30000),
  );
  if (typeof windowTitle === "string" && windowTitle.trim()) {
    const q = windowTitle.trim().toLowerCase();
    candidates = candidates.filter((w) => String(w.title || "").toLowerCase().includes(q));
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const za = typeof a.z_index === "number" ? a.z_index : -1e9;
    const zb = typeof b.z_index === "number" ? b.z_index : -1e9;
    if (zb !== za) return zb - za;
    const oa = a.is_on_screen === false ? 0 : 1;
    const ob = b.is_on_screen === false ? 0 : 1;
    if (ob !== oa) return ob - oa;
    const areaA = (a.bounds?.width || 0) * (a.bounds?.height || 0);
    const areaB = (b.bounds?.width || 0) * (b.bounds?.height || 0);
    return areaB - areaA;
  });
  return candidates[0];
}

function parseRunScriptResult(res) {
  if (!res || typeof res !== "object") return null;
  const sc = res.structuredContent;
  if (sc && typeof sc === "object") {
    if (sc.ok === false && sc.error) {
      return { ok: false, reason: "run_script_error", error: sc.error };
    }
    if (sc.value !== undefined && sc.value !== null) {
      return sc.value;
    }
    if ("ok" in sc && !("calls" in sc && "driver_calls" in sc)) {
      return sc;
    }
  }
  const text = Array.isArray(res.content)
    ? res.content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n")
    : "";
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") {
        if (parsed.value !== undefined && "calls" in parsed) return parsed.value;
        return parsed;
      }
    } catch {}
    const marker = "\nreturn value: ";
    const idx = text.lastIndexOf(marker);
    if (idx !== -1) {
      try {
        return JSON.parse(text.slice(idx + marker.length).trim());
      } catch {}
    }
    const idx2 = text.indexOf("return value: ");
    if (idx2 !== -1) {
      try {
        return JSON.parse(text.slice(idx2 + "return value: ".length).trim());
      } catch {}
    }
  }
  if (res.isError) {
    return { ok: false, reason: "run_script_error", error: text || "Unknown run_script error" };
  }
  return null;
}

function main() {
  const binPath = getDefaultCuaBin();
  const spawnArgs = getSpawnArgs();
  const modeFlags = parseProxyModeFlags();

  const STATE_STOPPED = "STOPPED";
  const STATE_STARTING = "STARTING";
  const STATE_READY = "READY";
  const STATE_STOPPING = "STOPPING";
  const STATE_CLOSED = "CLOSED";

  let childState = STATE_STOPPED;
  let eagerBootPending = !modeFlags.lazyChild;
  let childAttemptId = 0;
  let childProc = null;
  let childReadyPromise = null;
  let clientInitParams = null;
  let stdinEnded = false;
  let activeLocalOps = 0;

  const pendingRequests = new Map();
  const internalPending = new Map();
  const toolSchemaMeta = new Map();
  for (const tool of COMPACT_EAGER_TOOLS) {
    toolSchemaMeta.set(tool.name, {
      hasFullOutput: Boolean(tool.inputSchema?.properties?.full_output),
      additionalProperties: tool.inputSchema?.additionalProperties,
    });
  }
  const internalIdPrefix = `__cua_fast_int_${crypto.randomBytes(6).toString("hex")}_`;
  let internalSeq = 0;
  let shuttingDown = false;
  let killTimer = null;

  const bridgeDisabled = getEnvCaseInsensitive("CUA_FAST_DISABLE_BRIDGE")?.trim() === "1";
  let bridgeHub = null;

  async function initBridgeHub() {
    if (bridgeDisabled) return null;
    try {
      const mod = await import("./bg-bridge-hub.mjs");
      if (typeof mod?.ensureBridgeHub !== "function") return null;
      const extDir = getExtensionDir();
      const hubOpts = {
        port: getBridgePort(),
        stateDir: getBridgeStateDir(),
        keepAlive: false,
      };
      if (extDir) hubOpts.extensionDir = extDir;
      else hubOpts.extensionDir = null;
      bridgeHub = await mod.ensureBridgeHub(hubOpts);
      return bridgeHub;
    } catch (err) {
      process.stderr.write(`[mcp-spill-proxy] bridge hub disabled: ${err?.message || err}\n`);
      return null;
    }
  }

  const bridgeHubPromise = initBridgeHub();

  async function getBridgeHub() {
    if (bridgeDisabled) return null;
    if (bridgeHub) return bridgeHub;
    return await bridgeHubPromise;
  }

  function writeLineTo(proc, line) {
    if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) return false;
    proc.stdin.write(`${line}\n`);
    return true;
  }

  function writeToClient(line) {
    if (process.stdout.destroyed || !process.stdout.writable) return;
    process.stdout.write(`${line}\n`);
  }

  function sendRpcResult(msgId, result) {
    writeToClient(JSON.stringify({ jsonrpc: "2.0", id: msgId, result }));
  }

  function sendRpcError(msgId, code, message) {
    writeToClient(JSON.stringify({ jsonrpc: "2.0", id: msgId, error: { code, message: String(message) } }));
  }

  function sendToolResultToClient(msgId, payload, { isError = false, fullOutput = false } = {}) {
    const baseMsg = {
      jsonrpc: "2.0",
      id: msgId,
      result: {
        isError,
        content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }],
      },
    };
    if (!fullOutput && !isError) {
      try {
        const outMsg = maybeSpillToolResult(baseMsg);
        writeToClient(JSON.stringify(outMsg));
        return;
      } catch (err) {
        process.stderr.write(`[mcp-spill-proxy] spill failed, forwarding raw: ${err?.message || err}\n`);
      }
    }
    writeToClient(JSON.stringify(baseMsg));
  }

  function rejectPendingForProc(proc, reason) {
    for (const [key, entry] of Array.from(internalPending.entries())) {
      if (!proc || entry.proc === proc) {
        internalPending.delete(key);
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
    }
    for (const [key, req] of Array.from(pendingRequests.entries())) {
      if (!proc || req.proc === proc) {
        pendingRequests.delete(key);
        if (req.msgId !== undefined && req.msgId !== null && !process.stdout.destroyed) {
          sendRpcError(req.msgId, -32603, reason);
        }
      }
    }
  }

  function sendInternalRpcTo(proc, method, params = {}, timeoutMs = CHILD_RPC_TIMEOUT_MS) {
    if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
      return Promise.reject(new Error(`Child unavailable for ${method}`));
    }
    const internalId = `${internalIdPrefix}${++internalSeq}`;
    const key = makeMsgKey(internalId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        internalPending.delete(key);
        reject(new Error(`Child RPC timeout for ${method}`));
      }, timeoutMs);
      timer.unref?.();
      internalPending.set(key, { resolve, reject, timer, toolName: method, proc });
      writeLineTo(proc, JSON.stringify({ jsonrpc: "2.0", id: internalId, method, params }));
    });
  }

  async function callChildTool(toolName, toolArgs, timeoutMs = CHILD_RPC_TIMEOUT_MS, requestMeta = undefined) {
    const proc = await ensureChildReady();
    if (shuttingDown || !proc || proc.stdin.destroyed || !proc.stdin.writable) {
      throw new Error(`Child unavailable for ${toolName}`);
    }
    const params = { name: toolName, arguments: toolArgs };
    if (requestMeta !== undefined) {
      params._meta = requestMeta;
    }
    return await sendInternalRpcTo(proc, "tools/call", params, timeoutMs);
  }

  function handleChildStdoutLine(proc, attemptId, line) {
    if (attemptId !== childAttemptId) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      if (String(line || "").trim()) {
        process.stderr.write(`[mcp-spill-proxy] child stdout (non-JSON): ${line}\n`);
      }
      return;
    }

    if (msg && typeof msg === "object" && !msg.method && msg.id !== undefined && msg.id !== null) {
      const key = makeMsgKey(msg.id);

      const intReq = internalPending.get(key);
      if (intReq) {
        internalPending.delete(key);
        clearTimeout(intReq.timer);
        if (msg.error) {
          intReq.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          intReq.resolve(msg.result);
        }
        return;
      }

      const req = pendingRequests.get(key);
      if (req) pendingRequests.delete(key);

      if (req?.method === "initialize" && !msg.error && msg.result && typeof msg.result === "object") {
        const outMsg = {
          ...msg,
          result: {
            ...msg.result,
            protocolVersion: negotiateMcpProtocolVersion(msg.result.protocolVersion),
          },
        };
        writeToClient(JSON.stringify(outMsg));
        maybeFinishOnStdinEnd();
        return;
      }

      if (req?.method === "tools/list" && !msg.error && Array.isArray(msg.result?.tools)) {
        for (const tool of msg.result.tools) {
          if (tool && typeof tool.name === "string") {
            toolSchemaMeta.set(tool.name, {
              hasFullOutput: Boolean(tool.inputSchema?.properties?.full_output),
              additionalProperties: tool.inputSchema?.additionalProperties,
            });
          }
        }
        bridgeHubPromise
          .catch(() => null)
          .finally(() => {
            const outMsg = {
              ...msg,
              result: transformToolsListResult(msg.result, modeFlags.toolMode),
            };
            writeToClient(JSON.stringify(outMsg));
            maybeFinishOnStdinEnd();
          });
        return;
      }

      if (req?.restoreFocus) {
        restoreForegroundAndHealTraySync(req.prevFg || 0, {
          restoreCursor: Boolean(req.restoreCursor),
          prevCursorX: req.prevCursorX ?? 0,
          prevCursorY: req.prevCursorY ?? 0,
        });
      }

      if (
        req?.method === "tools/call" &&
        !req.fullOutput &&
        !msg.error &&
        msg.result &&
        !msg.result.isError &&
        Array.isArray(msg.result.content) &&
        !msg.result.content.some((block) => block && block.type === "image")
      ) {
        try {
          const outMsg = maybeSpillToolResult(msg);
          if (outMsg !== msg) {
            writeToClient(JSON.stringify(outMsg));
            maybeFinishOnStdinEnd();
            return;
          }
        } catch (err) {
          process.stderr.write(`[mcp-spill-proxy] spill failed, forwarding raw: ${err?.message || err}\n`);
        }
      }
    }

    writeToClient(line);
    maybeFinishOnStdinEnd();
  }

  function attachChildHandlers(proc, attemptId) {
    proc.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
    });

    proc.stdin.on("error", (err) => {
      if (err?.code !== "EPIPE") {
        process.stderr.write(`[mcp-spill-proxy] child stdin error: ${err?.message || err}\n`);
      }
    });

    createLineBufferReader(proc.stdout, (line) => handleChildStdoutLine(proc, attemptId, line));

    proc.on("error", (err) => {
      if (attemptId !== childAttemptId) return;
      rejectPendingForProc(proc, `Child spawn failed: ${err?.message || err}`);
      if (childProc === proc) childProc = null;
      childReadyPromise = null;
      if (!modeFlags.lazyChild) {
        childState = STATE_CLOSED;
        process.stderr.write(`[mcp-spill-proxy] spawn failed (${binPath}): ${err?.message || err}\n`);
        process.exit(1);
        return;
      }
      childState = shuttingDown ? STATE_CLOSED : STATE_STOPPED;
      process.stderr.write(`[mcp-spill-proxy] lazy child spawn failed (${binPath}): ${err?.message || err}\n`);
      maybeFinishOnStdinEnd();
    });

    proc.on("close", (code, signal) => {
      if (attemptId !== childAttemptId) return;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      rejectPendingForProc(proc, `Child exited with code=${code} signal=${signal}`);
      if (childProc === proc) childProc = null;
      childReadyPromise = null;
      const exitCode = signal && code === null ? 0 : (code ?? 0);

      if (!modeFlags.lazyChild || shuttingDown || childState === STATE_STOPPING || stdinEnded) {
        childState = STATE_CLOSED;
        const closeHub = (bridgeHub
          ? Promise.resolve(bridgeHub.close?.())
          : bridgeHubPromise.then((h) => h?.close?.())
        ).catch(() => {});
        closeHub.finally(() => {
          try {
            process.stdin.destroy();
          } catch {}
          if (process.stdout.destroyed || !process.stdout.writable) {
            process.exit(exitCode);
            return;
          }
          process.stdout.end(() => {
            process.exit(exitCode);
          });
        });
        return;
      }

      childState = STATE_STOPPED;
    });
  }

  function ensureChildReady() {
    if (shuttingDown || childState === STATE_STOPPING || childState === STATE_CLOSED) {
      return Promise.reject(new Error("Proxy is shutting down"));
    }
    if (childState === STATE_READY && childProc && childProc.exitCode === null) {
      return Promise.resolve(childProc);
    }
    if (childState === STATE_STARTING && childReadyPromise) {
      return childReadyPromise;
    }

    const attemptId = ++childAttemptId;
    childState = STATE_STARTING;

    if (!modeFlags.lazyChild && eagerBootPending) {
      eagerBootPending = false;
      const spawned = spawn(binPath, spawnArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      childProc = spawned;
      attachChildHandlers(spawned, attemptId);
      childState = STATE_READY;
      childReadyPromise = Promise.resolve(spawned);
      return childReadyPromise;
    }

    const readyPromise = (async () => {
      let spawned = null;
      try {
        spawned = spawn(binPath, spawnArgs, {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        if (shuttingDown || attemptId !== childAttemptId || childState !== STATE_STARTING) {
          try { spawned.kill(); } catch {}
          throw new Error("Child spawn aborted");
        }
        childProc = spawned;
        attachChildHandlers(spawned, attemptId);

        const initParams = clientInitParams || {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "cua-fast-win11-proxy", version: PROXY_VERSION },
        };
        await sendInternalRpcTo(spawned, "initialize", initParams, 15000);
        if (shuttingDown || attemptId !== childAttemptId || childState !== STATE_STARTING || spawned.exitCode !== null) {
          throw new Error("Child initialization aborted");
        }
        if (!writeLineTo(spawned, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }))) {
          throw new Error("Child closed stdin before initialized notification");
        }

        const listResult = await sendInternalRpcTo(spawned, "tools/list", {}, 15000).catch(() => null);
        if (spawned.exitCode !== null || spawned.stdin?.destroyed || !spawned.stdin?.writable) {
          throw new Error("Child became unavailable during tools/list");
        }
        if (Array.isArray(listResult?.tools)) {
          for (const tool of listResult.tools) {
            if (tool && typeof tool.name === "string") {
              toolSchemaMeta.set(tool.name, {
                hasFullOutput: Boolean(tool.inputSchema?.properties?.full_output),
                additionalProperties: tool.inputSchema?.additionalProperties,
              });
            }
          }
        }
        if (shuttingDown || attemptId !== childAttemptId || childState !== STATE_STARTING || spawned.exitCode !== null) {
          throw new Error("Child became unavailable during handshake");
        }
        childState = STATE_READY;
        queueMicrotask(() => maybeFinishOnStdinEnd());
        return spawned;
      } catch (err) {
        if (spawned && spawned.exitCode === null) {
          try { spawned.kill(); } catch {}
        }
        if (attemptId === childAttemptId) {
          if (childProc === spawned) childProc = null;
          childReadyPromise = null;
          if (childState === STATE_STARTING) {
            childState = shuttingDown ? STATE_CLOSED : STATE_STOPPED;
          }
        }
        queueMicrotask(() => maybeFinishOnStdinEnd());
        throw err;
      }
    })();

    childReadyPromise = readyPromise;
    return readyPromise;
  }

  function flushAndExit(exitCode) {
    if (process.stdout.destroyed || !process.stdout.writable) {
      process.exit(exitCode);
      return;
    }
    process.stdout.end(() => {
      process.exit(exitCode);
    });
  }

  function shutdown(fallbackExitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    const proc = childProc;
    childAttemptId += 1;
    childReadyPromise = null;
    childState = proc ? STATE_STOPPING : STATE_CLOSED;
    rejectPendingForProc(null, "Proxy shutting down");
    const rawCloseHub = (bridgeHub
      ? Promise.resolve(bridgeHub.close?.())
      : bridgeHubPromise.then((h) => h?.close?.())
    ).catch(() => {});
    const closeHubPromise = Promise.race([
      rawCloseHub,
      new Promise((resolve) => {
        const t = setTimeout(resolve, 800);
        t.unref?.();
      }),
    ]);
    if (!proc) {
      closeHubPromise.finally(() => flushAndExit(fallbackExitCode));
      return;
    }
    try {
      if (!proc.stdin.destroyed) proc.stdin.end();
    } catch {}
    if (proc.exitCode === null && proc.signalCode === null) {
      killTimer = setTimeout(() => {
        try {
          proc.kill();
        } catch {}
        closeHubPromise.finally(() => flushAndExit(fallbackExitCode));
      }, 1500);
      killTimer.unref();
    } else {
      closeHubPromise.finally(() => flushAndExit(fallbackExitCode));
    }
  }

  function maybeFinishOnStdinEnd() {
    if (!stdinEnded || shuttingDown) return;
    if (activeLocalOps > 0 || pendingRequests.size > 0 || internalPending.size > 0) return;
    if (childState === STATE_STARTING) return;

    const proc = childProc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
      shutdown(0);
      return;
    }
    if (!proc.stdin.destroyed) {
      try {
        proc.stdin.end();
      } catch {}
    }
    if (!killTimer) {
      killTimer = setTimeout(() => {
        try {
          proc.kill();
        } catch {}
        shutdown(0);
      }, 2000);
      killTimer.unref();
    }
  }

  if (!modeFlags.lazyChild) {
    void ensureChildReady();
  }

function computePipelineTimeoutMs(steps, explicitTimeoutMs) {
  if (Number.isInteger(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return explicitTimeoutMs;
  }
  let sum = 5000;
  let hasUpload = false;
  for (const s of Array.isArray(steps) ? steps : []) {
    if (Number.isInteger(s?.timeoutMs) && s.timeoutMs > 0) {
      sum += s.timeoutMs;
    } else if (s?.action === "upload_file") {
      hasUpload = true;
      sum += 45000;
    } else if (s?.action === "open_url") {
      sum += 8000;
    } else if (s?.action === "wait_text") {
      sum += 4000;
    } else if (s?.action === "sleep") {
      sum += Number.isInteger(s?.ms) && s.ms >= 0 ? s.ms : 150;
    } else {
      sum += 1500;
    }
  }
  const maxCap = hasUpload ? 180000 : 90000;
  return Math.min(maxCap, Math.max(15000, sum));
}

  async function handleRunBrowserPipeline(msg) {
    const reqRpcMeta = msg.params?._meta;
    const args =
      msg.params?.arguments && typeof msg.params.arguments === "object"
        ? msg.params.arguments
        : {};
    const fullOutput = Boolean(args.full_output);

    if (!Array.isArray(args.steps) || args.steps.length === 0) {
      sendToolResultToClient(
        msg.id,
        { ok: false, reason: "invalid_steps", message: "steps must be a non-empty array" },
        { isError: true, fullOutput },
      );
      return;
    }

    const rawMode = typeof args.mode === "string" ? args.mode.trim().toLowerCase() : "auto";
    const mode =
      rawMode === "auto" || rawMode === "extension" || rawMode === "uia" ? rawMode : "auto";
    const bgFirst = args.backgroundFirst !== false;
    const restoreFocus = args.restoreFocus !== false;
    const allowHrefFallback = args.allowHrefFallback !== false;

    const mergedReads = {};
    let extRes = null;
    let extSteps = [];
    let remainingSteps = args.steps;
    let extHandoff = false;
    let extMeta = {};
    let preferredApp = "";

    const hub = await getBridgeHub();

    if (mode !== "uia") {
      if (!hub) {
        if (mode === "extension") {
          sendToolResultToClient(
            msg.id,
            {
              ok: false,
              routeUsed: "extension-background",
              focusStolen: false,
              fallbackToUia: false,
              reason: "bridge_unavailable",
              completedSteps: 0,
              steps: [],
              reads: mergedReads,
            },
            { isError: false, fullOutput },
          );
          return;
        }
      } else {
        const wantedBrowser = typeof args.browser === "string" ? args.browser.trim().toLowerCase() : "";
        if (wantedBrowser === "edge") preferredApp = "msedge";
        else if (wantedBrowser === "chrome") preferredApp = "chrome";

        extRes = await hub.execPipeline({
          steps: args.steps,
          browser: wantedBrowser || undefined,
          tabId: args.tabId,
          urlPattern: args.urlPattern,
          windowTitle: args.windowTitle,
          activateTab: args.activateTab,
          timeoutMs: computePipelineTimeoutMs(args.steps, args.timeoutMs),
        });
        if (!preferredApp) {
          if (extRes?.browser === "edge") preferredApp = "msedge";
          else if (extRes?.browser === "chrome") preferredApp = "chrome";
        }
        if (extRes?.reads && typeof extRes.reads === "object") {
          Object.assign(mergedReads, extRes.reads);
        }
        extSteps = Array.isArray(extRes?.steps) ? extRes.steps : [];

        if (extRes?.ok) {
          sendToolResultToClient(
            msg.id,
            {
              ...extRes,
              ok: true,
              routeUsed: "extension-background",
              focusStolen: false,
              steps: extSteps,
              reads: mergedReads,
            },
            { isError: false, fullOutput },
          );
          return;
        }

        const hasNativeUiaStep = args.steps.some((st) => st?.action === "native_uia");
        if (
          mode === "auto" &&
          extRes?.reason === "file_dialog_requires_uia" &&
          !hasNativeUiaStep &&
          args.allowUiaFallback !== true
        ) {
          sendToolResultToClient(
            msg.id,
            {
              ...extRes,
              ok: false,
              routeUsed: "extension-background",
              focusStolen: false,
              fallbackToUia: false,
              reason: "file_dialog_requires_uia_use_upload_file_step",
              steps: extSteps,
              reads: mergedReads,
            },
            { isError: false, fullOutput },
          );
          return;
        }

        if (mode === "extension" || !extRes?.fallbackToUia) {
          sendToolResultToClient(
            msg.id,
            {
              ...extRes,
              ok: false,
              routeUsed: "extension-background",
              focusStolen: false,
              steps: extSteps,
              reads: mergedReads,
            },
            { isError: false, fullOutput },
          );
          return;
        }

        let completedCount =
          Number.isInteger(extRes.completedSteps) && extRes.completedSteps >= 0
            ? extRes.completedSteps
            : 0;
        if (!extRes?.ok && extRes?.fallbackToUia && args.steps.length > 0) {
          completedCount = Math.min(completedCount, args.steps.length - 1);
        }
        if (
          extRes?.reason === "no_extension_connected" &&
          extSteps.length === 0 &&
          completedCount === 0
        ) {
          remainingSteps = args.steps;
          extHandoff = false;
          extMeta = {};
        } else {
          remainingSteps = args.steps.slice(completedCount);
          extHandoff = completedCount > 0 || extSteps.length > 0;
          extMeta = {
            extensionReason: extRes.reason || null,
            extensionCompletedSteps: completedCount,
          };
        }
      }
    }

    if (remainingSteps.length === 0) {
      sendToolResultToClient(
        msg.id,
        {
          ...(extRes && typeof extRes === "object" ? extRes : {}),
          ok: Boolean(extRes?.ok),
          routeUsed: "extension-background",
          focusStolen: false,
          steps: extSteps,
          reads: mergedReads,
          ...extMeta,
        },
        { isError: false, fullOutput },
      );
      return;
    }

    // Engine B: Win11 UIA Fallback / Direct UIA Mode with guaranteed tray heal + focus & cursor restore
    let prevSnap = null;
    let prevFg = 0;
    let uiaExecuted = false;
    let finalPayload;
    try {
      let pid = Number.isInteger(args.pid) && args.pid > 0 ? args.pid : 0;
      let wid = Number.isInteger(args.window_id) && args.window_id > 0 ? args.window_id : 0;
      if (!pid || !wid) {
        const listRes = await callChildTool("list_windows", { on_screen_only: false }, CHILD_RPC_TIMEOUT_MS, reqRpcMeta);
        const windows = extractWindowsList(listRes);
        const chosen = pickBrowserWindow(windows, {
          pid,
          wid,
          windowTitle: args.windowTitle,
          preferredApp,
        });
        if (!chosen) {
          finalPayload = {
            ok: false,
            reason: "browser_window_not_found",
            routeUsed: extHandoff
              ? "hybrid-extension-then-uia"
              : bgFirst
                ? "uia-background-first"
                : "uia-foreground",
            steps: extSteps,
            reads: mergedReads,
            focusRestoredTo: null,
            ...extMeta,
          };
        } else {
          pid = chosen.pid;
          wid = chosen.window_id;
        }
      }

      if (!finalPayload) {
        prevSnap = restoreFocus ? probeDesktopStateSync() : null;
        prevFg = prevSnap ? prevSnap.foregroundHwnd : 0;
        uiaExecuted = true;
        const buildUiaScript = (stepsSlice) =>
          `${FAST_EXT_PRELUDE}\nreturn await fastExt.runPipeline(${pid}, ${wid}, ${JSON.stringify(stepsSlice)}, { backgroundFirst: ${bgFirst}, allowHrefFallback: ${allowHrefFallback} });`;
        let uiaRaw = await callChildTool("run_script", { script: buildUiaScript(remainingSteps) }, CHILD_RPC_TIMEOUT_MS, reqRpcMeta);
        let uiaRes = parseRunScriptResult(uiaRaw);
        const priorUiaSteps = Array.isArray(uiaRes?.steps) ? uiaRes.steps : [];
        const isForegroundLocked =
          !uiaRes?.ok &&
          /foreground_unavailable/i.test(
            `${String(uiaRes?.reason || "")} ${String(uiaRes?.error?.message || uiaRes?.error || "")}`,
          );
        let uiaSteps = priorUiaSteps;
        if (uiaRes?.reads && typeof uiaRes.reads === "object") {
          Object.assign(mergedReads, uiaRes.reads);
        }
        if (uiaRes?.reason === "chromium_occluded_no_dom" || isForegroundLocked) {
          const retrySteps = remainingSteps.slice(priorUiaSteps.length);
          if (retrySteps.length > 0) {
            unoccludeHwndSync(wid);
            uiaRaw = await callChildTool("run_script", { script: buildUiaScript(retrySteps) }, CHILD_RPC_TIMEOUT_MS, reqRpcMeta);
            uiaRes = parseRunScriptResult(uiaRaw);
            if (uiaRes?.reads && typeof uiaRes.reads === "object") {
              Object.assign(mergedReads, uiaRes.reads);
            }
            const retryUiaSteps = Array.isArray(uiaRes?.steps) ? uiaRes.steps : [];
            uiaSteps = [...priorUiaSteps, ...retryUiaSteps];
          }
        }
        const routeUsed = extHandoff
          ? "hybrid-extension-then-uia"
          : bgFirst
            ? "uia-background-first"
            : "uia-foreground";
        finalPayload = {
          ...(uiaRes && typeof uiaRes === "object" ? uiaRes : { ok: false, reason: "invalid_uia_result" }),
          routeUsed,
          pid,
          windowId: wid,
          steps: [...extSteps, ...uiaSteps],
          reads: mergedReads,
          focusRestoredTo: restoreFocus ? prevFg || null : null,
          ...extMeta,
        };
      }
    } finally {
      if (uiaExecuted) {
        restoreForegroundAndHealTraySync(restoreFocus ? prevFg : 0, {
          restoreCursor: Boolean(restoreFocus && prevSnap?.hasCursor),
          prevCursorX: prevSnap?.cursorX ?? 0,
          prevCursorY: prevSnap?.cursorY ?? 0,
        });
      }
    }

    sendToolResultToClient(msg.id, finalPayload, { isError: false, fullOutput });
  }

  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") {
      shutdown(0);
    }
  });

  createLineBufferReader(
    process.stdin,
    (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        if (childProc && childState === STATE_READY) writeLineTo(childProc, line);
        return;
      }

      if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
        if (childProc && childState === STATE_READY) writeLineTo(childProc, line);
        return;
      }

      const hasId = msg.id !== undefined && msg.id !== null;
      if (!hasId) {
        if (modeFlags.lazyChild) {
          if (msg.method === "notifications/initialized") return;
          if (childProc && childState === STATE_READY) writeLineTo(childProc, line);
          return;
        }
        if (childProc) writeLineTo(childProc, line);
        return;
      }

      let payloadLine = line;
      if (msg.method === "initialize") {
        const negotiatedProto = negotiateMcpProtocolVersion(msg.params?.protocolVersion);
        clientInitParams = { ...(msg.params || {}), protocolVersion: negotiatedProto };
        if (modeFlags.lazyChild) {
          sendRpcResult(msg.id, {
            protocolVersion: negotiatedProto,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "cua-fast-win11", version: PROXY_VERSION },
            instructions:
              "Windows 11 zero-focus browser automation via run_browser_pipeline (MV3 bridge :17321 + lazy Win11 UIA fallback).",
          });
          return;
        }
        payloadLine = JSON.stringify({
          ...msg,
          params: clientInitParams,
        });
      }

      if (modeFlags.lazyChild) {
        if (msg.method === "ping") {
          sendRpcResult(msg.id, {});
          return;
        }
        if (msg.method === "resources/list") {
          sendRpcResult(msg.id, { resources: [] });
          return;
        }
        if (msg.method === "prompts/list") {
          sendRpcResult(msg.id, { prompts: [] });
          return;
        }
        if (msg.method === "tools/list" && modeFlags.toolMode !== "full") {
          activeLocalOps += 1;
          bridgeHubPromise
            .catch(() => null)
            .finally(() => {
              sendRpcResult(msg.id, transformToolsListResult({ tools: [] }, modeFlags.toolMode));
              activeLocalOps -= 1;
              maybeFinishOnStdinEnd();
            });
          return;
        }
      }

      const key = makeMsgKey(msg.id);
      const toolName = msg.params?.name;
      const fullOutput = Boolean(msg.params?.arguments?.full_output);

      if (msg.method === "tools/call" && toolName === "run_browser_pipeline") {
        activeLocalOps += 1;
        handleRunBrowserPipeline(msg)
          .catch((err) => {
            sendToolResultToClient(
              msg.id,
              { ok: false, reason: "proxy_pipeline_error", error: String(err?.message || err) },
              { isError: true, fullOutput },
            );
          })
          .finally(() => {
            activeLocalOps -= 1;
            maybeFinishOnStdinEnd();
          });
        return;
      }

      if (msg.method === "tools/call" && modeFlags.toolMode === "browser-only") {
        sendRpcError(msg.id, -32601, `Tool '${String(toolName || "")}' is disabled in --browser-only mode`);
        maybeFinishOnStdinEnd();
        return;
      }

      const reqMeta = {
        msgId: msg.id,
        proc: null,
        method: msg.method,
        name: toolName,
        fullOutput,
        restoreFocus: false,
        prevFg: 0,
        restoreCursor: false,
        prevCursorX: 0,
        prevCursorY: 0,
      };

      function prepareChildDispatch(proc) {
        if (shuttingDown || !proc || proc.exitCode !== null || proc.signalCode !== null) {
          return null;
        }
        let outLine = payloadLine;
        if (msg.method === "tools/call" && msg.params?.arguments && typeof msg.params.arguments === "object") {
          let nextArgs = msg.params.arguments;
          let modified = false;

          if (Object.prototype.hasOwnProperty.call(nextArgs, "full_output")) {
            const meta = toolSchemaMeta.get(toolName);
            if (meta && !meta.hasFullOutput && meta.additionalProperties === false) {
              const { full_output: _removed, ...restArgs } = nextArgs;
              nextArgs = restArgs;
              modified = true;
            }
          }

          if (shouldAutoRestoreFocus(toolName, nextArgs)) {
            const snap = probeDesktopStateSync();
            reqMeta.restoreFocus = true;
            reqMeta.prevFg = snap.foregroundHwnd;
            reqMeta.restoreCursor = Boolean(snap.hasCursor);
            reqMeta.prevCursorX = snap.cursorX;
            reqMeta.prevCursorY = snap.cursorY;
          }

          if (toolName === "run_script" && typeof nextArgs.script === "string") {
            const usesFastExt = FAST_EXT_USED_RE.test(nextArgs.script);
            const unoccludeMatch = UNOCCLUDE_DIRECTIVE_RE.exec(nextArgs.script);
            if (unoccludeMatch) {
              unoccludeHwndSync(Number(unoccludeMatch[1]));
            }
            if (usesFastExt && !nextArgs.script.includes("const fastExt =")) {
              nextArgs = { ...nextArgs, script: `${FAST_EXT_PRELUDE}\n${nextArgs.script}` };
              modified = true;
            }
          }

          if (modified) {
            outLine = JSON.stringify({
              ...msg,
              params: { ...msg.params, arguments: nextArgs },
            });
          }
        }
        return outLine;
      }

      if (!modeFlags.lazyChild && childProc && childState === STATE_READY && childProc.exitCode === null) {
        const outLine = prepareChildDispatch(childProc);
        if (outLine) {
          reqMeta.proc = childProc;
          pendingRequests.set(key, reqMeta);
          if (!writeLineTo(childProc, outLine)) {
            pendingRequests.delete(key);
            sendRpcError(msg.id, -32603, "Child stdin unavailable");
            maybeFinishOnStdinEnd();
          }
          return;
        }
      }

      activeLocalOps += 1;
      ensureChildReady()
        .then((proc) => {
          const outLine = prepareChildDispatch(proc);
          reqMeta.proc = proc;
          pendingRequests.set(key, reqMeta);
          if (!outLine || !writeLineTo(proc, outLine)) {
            pendingRequests.delete(key);
            sendRpcError(msg.id, -32603, "Child stdin unavailable");
          }
        })
        .catch((err) => {
          sendRpcError(msg.id, -32603, err?.message || "Child unavailable");
        })
        .finally(() => {
          activeLocalOps -= 1;
          maybeFinishOnStdinEnd();
        });
    },
    () => {
      stdinEnded = true;
      maybeFinishOnStdinEnd();
    },
  );

  for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"]) {
    process.on(sig, () => {
      shutdown(0);
    });
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
