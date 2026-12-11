#!/usr/bin/env node
/**
 * fast_click_helper.mjs (v4)
 * Windows 11 fast UIA-first web/GUI click model router, bidirectional icon+label
 * ancestor/sibling token resolver, Chrome (view_1012) + Edge (view_1017) omnibox
 * detector, Background-First fastExt pipeline builder, and run_script linter.
 */

const CLICKABLE_ROLES = new Set([
  "Group",
  "Hyperlink",
  "Button",
  "ListItem",
  "TabItem",
  "MenuItem",
  "RadioButton",
  "CheckBox",
  "TreeItem",
  "SplitButton",
  "ToggleButton",
  "ComboBox",
  "Edit",
]);

const CONTAINER_NO_WALK_ROLES = new Set([
  "Pane",
  "Window",
  "Document",
  "ToolBar",
  "ScrollBar",
]);

const RE_TREE_NODE_LINE = /^(\s*)-\s+(?:\[(\d+)\]\s+)?([A-Za-z][A-Za-z0-9_]*)(?:\s+"(.*?)"(?=\s+\[|$))?(.*)$/;
const RE_TAIL_ACTIONS = /actions=\[([^\]]*)\]/;
const RE_TAIL_ID = /\bid=([^\s\]]+)/;
const RE_TAIL_HELP = /\bhelp="([^"]*)"/;
const RE_TAIL_VALUE = /\bvalue="([^"]*)"/;
const RE_TAIL_SELECTED = /\bselected=true\b/;
const RE_HTTP_URL = /^https?:\/\//i;
const RE_ROW_INDEX = /\[(\d+)\]/;
const RE_OMNIBOX_EDIT = /\bEdit\s+"[^"]*(?:Address and search bar|地址和搜索栏|Address)[^"]*"/i;
const RE_TAB_ITEM = /\bTabItem\b/;
const RE_TAB_ITEM_LABEL = /TabItem\s+"(.*?)"(?:\s+\[|$)/;

function isOmniboxNode(node) {
  if (!node) return false;
  return node.id === "view_1012" || node.id === "view_1017";
}

/**
 * Select the fastest model tier that preserves accuracy/intelligence for the task.
 */
export function selectFastModel(ctx = {}) {
  const {
    surface = "external_browser",
    steps = 1,
    needsScreenshot = false,
    needsCodegen = true,
    parentContextTokens = 0,
    planModeActive = false,
    runtime = "antigravity",
    decisionMode = false,
  } = ctx;

  const planModeAction = planModeActive ? "instant_one_sentence_exit" : "none";

  if (runtime === "gemini_sdk") {
    if (decisionMode || (!needsScreenshot && !needsCodegen && surface === "decision")) {
      return {
        planModeAction,
        runtime,
        route: "gemini_decisions_api",
        model: "gemini-decision-1",
        apiVersion: "v1beta",
        endpoint: "decisions.create",
        outputTokens: 0,
        reason: "Calibrated yes/no or choice verification with 0 output tokens.",
      };
    }
    if (needsScreenshot) {
      return {
        planModeAction,
        runtime,
        route: "gemini_interactions_multimodal",
        model: "gemini-4-hydrogen",
        store: true,
        usePreviousInteractionId: true,
        reason: "Lowest multimodal TTFT for visual grounding while keeping store=true KV reuse.",
      };
    }
    if (!needsCodegen) {
      return {
        planModeAction,
        runtime,
        route: "gemini_interactions_text_fast",
        model: "gemini-3.5-flash-lite",
        reason: "Fastest text-only DOM/UIA selector parsing with zero visual workload.",
      };
    }
    return {
      planModeAction,
      runtime,
      route: "gemini_interactions_codegen",
      model: "gemini-4-neon",
      reason: "Frontier reasoning + fast end-to-end completion for zero-retry closed-loop JS generation.",
    };
  }

  if (surface === "webview") {
    return {
      planModeAction,
      runtime,
      route: "subagent_browser",
      typeName: "browser",
      model: "flash",
      reuseViaSendMessage: true,
      quarantineScreenshotsInSubagent: true,
      reason: "Built-in webview clicks run fastest in persistent browser subagent with flash model.",
    };
  }

  if (surface === "text_poll" && !needsScreenshot && !needsCodegen) {
    return {
      planModeAction,
      runtime,
      route: "subagent_light",
      typeName: "fast-click-runner",
      model: "flash_lite",
      reuseViaSendMessage: true,
      quarantineScreenshotsInSubagent: true,
      reason: "Pure text polling without screenshot grounding or codegen fits flash_lite safely.",
    };
  }

  if (steps === 1 && !needsScreenshot && parentContextTokens <= 40000) {
    return {
      planModeAction,
      runtime,
      route: "direct_single_call_js",
      model: "active_executor",
      useFastExt: true,
      reuseViaSendMessage: false,
      quarantineScreenshotsInSubagent: false,
      reason: "1-call closed-loop JS avoids subagent spawn hop (~3-4s saved) with 0 image pollution.",
    };
  }

  if (steps >= 2 && steps <= 6 && !needsScreenshot && parentContextTokens <= 80000) {
    return {
      planModeAction,
      runtime,
      route: "direct_single_call_pipeline",
      model: "active_executor",
      useFastExt: true,
      reuseViaSendMessage: false,
      quarantineScreenshotsInSubagent: false,
      reason: "Single closed-loop pipeline executes N<=6 UIA steps in 1 call with 0 screenshot bloat.",
    };
  }

  return {
    planModeAction,
    runtime,
    route: "subagent_flash_runner",
    typeName: "fast-click-runner",
    model: "flash",
    reuseViaSendMessage: true,
    quarantineScreenshotsInSubagent: true,
    reason: "Flash keeps visual coordinate & JS synthesis quality intact at ~1-2s TTFT while isolating PNGs.",
  };
}

function parseTreeNodes(treeMarkdown) {
  const lines = String(treeMarkdown || "").split(/\r?\n/);
  const nodes = [];
  const stack = [];

  for (const rawLine of lines) {
    const m = rawLine.match(RE_TREE_NODE_LINE);
    if (!m) continue;
    const indent = m[1].length;
    const rowIndex = m[2] !== undefined ? Number(m[2]) : null;
    const role = m[3];
    const label = m[4] !== undefined ? m[4] : null;
    const tail = m[5] || "";
    const am = tail.match(RE_TAIL_ACTIONS);
    const idm = tail.match(RE_TAIL_ID);
    const hm = tail.match(RE_TAIL_HELP);
    const vm = tail.match(RE_TAIL_VALUE);
    const value = vm ? vm[1] : null;
    const href = value && RE_HTTP_URL.test(value) ? value : null;

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const node = {
      idx: nodes.length,
      parentIdx: parent ? parent.idx : null,
      indent,
      rowIndex,
      role,
      label,
      id: idm ? idm[1] : null,
      help: hm ? hm[1] : null,
      value,
      href,
      actions: am ? am[1].split(",").map((s) => s.trim()).filter(Boolean) : [],
      selected: RE_TAIL_SELECTED.test(tail),
      line: rawLine,
      children: [],
    };
    nodes.push(node);
    if (parent) parent.children.push(node.idx);
    stack.push(node);
  }
  return nodes;
}

function isClickableNode(node) {
  if (!node || node.rowIndex === null) return false;
  if (
    node.actions.includes("invoke") ||
    node.actions.includes("select") ||
    node.actions.includes("toggle") ||
    node.actions.includes("expand")
  ) {
    return true;
  }
  if (node.actions.length === 1 && node.actions[0] === "text") return false;
  return CLICKABLE_ROLES.has(node.role);
}

function collectClickableDescendants(nodes, rootNode) {
  const out = [];
  const q = [...rootNode.children];
  for (let qi = 0; qi < q.length; qi++) {
    const cur = nodes[q[qi]];
    if (!cur) continue;
    if (isClickableNode(cur)) out.push(cur);
    for (let ci = 0; ci < cur.children.length; ci++) q.push(cur.children[ci]);
  }
  return out;
}

function nodeMatchesQuery(node, targetQuery, exact) {
  const fields = [node.label, node.id, node.help].filter((v) => v !== null && v !== "");
  if (targetQuery instanceof RegExp) {
    return fields.some((f) => targetQuery.test(f));
  }
  const qLower = String(targetQuery || "").trim().toLowerCase();
  if (!qLower) return false;
  if (exact) {
    return fields.some((f) => f.toLowerCase() === qLower);
  }
  return fields.some((f) => f.toLowerCase().includes(qLower));
}

/**
 * Extract browser omnibox (Chrome view_1012 or Edge view_1017), docUrl, and tab summary.
 */
export function snapInfoFromTree(snapshotId, treeMarkdown, uiTreeRevision = 0) {
  let addr = null;
  let addrToken = null;
  let docUrl = null;
  let tabCount = 0;
  let selectedTab = null;
  let seenDoc = false;
  let hasRootDoc = false;

  for (const line of String(treeMarkdown || "").split(/\r?\n/)) {
    if (line.includes("id=view_1012") || line.includes("id=view_1017")) {
      const mv = line.match(RE_TAIL_VALUE);
      const mr = line.match(RE_ROW_INDEX);
      if (mv) addr = mv[1];
      if (mr) addrToken = `${snapshotId}:${mr[1]}`;
    } else if (!addrToken && RE_OMNIBOX_EDIT.test(line)) {
      const mv = line.match(RE_TAIL_VALUE);
      const mr = line.match(RE_ROW_INDEX);
      if (mv && addr === null) addr = mv[1];
      if (mr) addrToken = `${snapshotId}:${mr[1]}`;
    }
    if (line.includes("Document") && line.includes("id=RootWebArea")) {
      seenDoc = true;
      hasRootDoc = true;
      if (!docUrl) {
        const mv = line.match(RE_TAIL_VALUE);
        if (mv) docUrl = mv[1];
      }
    }
    if ((line.includes("TabItem") && line.includes("id=view_20")) || (!seenDoc && RE_TAB_ITEM.test(line))) {
      tabCount++;
      if (RE_TAIL_SELECTED.test(line)) {
        const mt = line.match(RE_TAB_ITEM_LABEL);
        if (mt) selectedTab = mt[1];
      }
    }
  }
  return { addr, addrToken, docUrl, tabCount, selectedTab, hasRootDoc, rev: uiTreeRevision };
}

/**
 * Resolve clickable snapshot-bound element tokens from cua-driver tree_markdown.
 */
export function resolveTokenFromTree(snapshotId, treeMarkdown, targetQuery, opts = {}) {
  const { exact = false, rolePrefer = null, excludeChromeUrl = true, preferIcon = true } = opts;
  const nodes = parseTreeNodes(treeMarkdown);
  const rawMatches = [];
  const qLower = targetQuery instanceof RegExp ? "" : String(targetQuery || "").trim().toLowerCase();

  for (const node of nodes) {
    if (excludeChromeUrl && isOmniboxNode(node)) continue;
    if (CONTAINER_NO_WALK_ROLES.has(node.role) && node.rowIndex === null) continue;
    if (!nodeMatchesQuery(node, targetQuery, exact)) continue;

    let resolvedNode = null;
    let iconNode = null;
    let textNode = null;
    let href = node.href || null;

    if (node.rowIndex !== null && (isClickableNode(node) || node.role === rolePrefer)) {
      resolvedNode = node;
      if (node.parentIdx !== null && (node.role === "Hyperlink" || node.role === "Button")) {
        const parent = nodes[node.parentIdx];
        const siblings = parent.children.map((i) => nodes[i]).filter((s) => s.idx !== node.idx && isClickableNode(s));
        const isPureIcon = (s) =>
          (!s.label || s.label === "") &&
          s.role === node.role &&
          s.children.every((ci) => !nodes[ci].label || /^[\ue000-\uf8ff\u200b]+$/.test(nodes[ci].label));
        const sameHrefIcon = siblings.find(
          (s) => isPureIcon(s) && ((node.href && s.href === node.href) || (!node.href && !s.href)),
        );
        const adjacentIcon =
          sameHrefIcon ||
          siblings.find((s) => isPureIcon(s) && !s.href && !node.href);
        if (adjacentIcon) {
          iconNode = adjacentIcon;
          textNode = node;
        }
      }
    } else {
      const descClickables = collectClickableDescendants(nodes, node);
      if (node.rowIndex === null && descClickables.length > 0 && (node.role === "ListItem" || node.role === "Group")) {
        const queryMatchingChildren = descClickables.filter((d) => nodeMatchesQuery(d, targetQuery, exact));
        const primary = queryMatchingChildren[0] || descClickables[0];
        resolvedNode = primary;
        href = primary.href || href;
        const unlabeledIcon = descClickables.find(
          (d) =>
            (!d.label || d.label === "") &&
            d.idx !== primary.idx &&
            ((primary.href && d.href === primary.href) || (!primary.href && !d.href) || d === descClickables[0]),
        );
        if (unlabeledIcon && unlabeledIcon.idx !== primary.idx) {
          iconNode = unlabeledIcon;
          textNode = primary;
        } else if (!primary.label) {
          iconNode = primary;
        }
      } else {
        let pIdx = node.parentIdx;
        while (pIdx !== null) {
          const anc = nodes[pIdx];
          if (isClickableNode(anc)) {
            resolvedNode = anc;
            href = anc.href || href;
            break;
          }
          pIdx = anc.parentIdx;
        }
        if (!resolvedNode && node.rowIndex !== null) resolvedNode = node;
      }
    }

    if (!resolvedNode || resolvedNode.rowIndex === null) continue;

    if (iconNode && !href) href = iconNode.href || null;
    if (textNode && !href) href = textNode.href || href;

    let primaryNode = resolvedNode;
    let altNode = null;
    if (iconNode && textNode && iconNode.idx !== textNode.idx) {
      primaryNode = preferIcon ? iconNode : textNode;
      altNode = preferIcon ? textNode : iconNode;
    }

    const token = `${snapshotId}:${primaryNode.rowIndex}`;
    const altToken = altNode ? `${snapshotId}:${altNode.rowIndex}` : null;
    const iconToken = iconNode ? `${snapshotId}:${iconNode.rowIndex}` : (!primaryNode.label ? token : null);
    const roleMatchBonus =
      rolePrefer && (node.role === rolePrefer || resolvedNode.role === rolePrefer || primaryNode.role === rolePrefer)
        ? 2
        : 0;
    const exactBonus =
      (node.label || "").toLowerCase() === qLower || (node.id || "").toLowerCase() === qLower ? 2 : 0;
    const directClickBonus = node.rowIndex !== null && isClickableNode(node) ? 1 : 0;

    const dedupKey =
      href && resolvedNode.parentIdx !== null
        ? `parent:${resolvedNode.parentIdx}|href:${href}`
        : `tok:${token}`;

    rawMatches.push({
      dedupKey,
      token,
      altToken,
      iconToken,
      href,
      rowIndex: primaryNode.rowIndex,
      role: primaryNode.role,
      matchedRole: node.role,
      matchedId: node.id || null,
      label: (textNode && textNode.label) || node.label || primaryNode.label || node.id || node.line.trim(),
      selected: Boolean(primaryNode.selected || resolvedNode.selected || node.selected),
      score: roleMatchBonus + exactBonus + directClickBonus,
      matchedLine: node.line.trim(),
      ancestorLine: primaryNode.line.trim(),
      clickableTarget: isClickableNode(primaryNode),
    });
  }

  const byKey = new Map();
  for (const item of rawMatches) {
    const prev = byKey.get(item.dedupKey);
    if (!prev || item.score > prev.score) {
      byKey.set(item.dedupKey, item);
    } else if (prev && !prev.altToken && item.altToken) {
      prev.altToken = item.altToken;
    }
  }
  let deduped = Array.from(byKey.values()).map(({ dedupKey, ...rest }) => rest);
  if (rolePrefer) {
    const preferred = deduped.filter((d) => d.role === rolePrefer || d.matchedRole === rolePrefer);
    if (preferred.length > 0) deduped = preferred;
  }
  const clickableOnly = deduped.filter((d) => d.clickableTarget);
  if (clickableOnly.length > 0) deduped = clickableOnly;
  const exactOnly = deduped.filter(
    (d) =>
      (d.label || "").toLowerCase() === qLower ||
      (d.matchedId || "").toLowerCase() === qLower ||
      d.matchedLine.includes(`id=${targetQuery}`),
  );
  if (exactOnly.length > 0) deduped = exactOnly;
  deduped.sort((a, b) => b.score - a.score);
  return deduped;
}

function stripComments(jsText) {
  return String(jsText || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\r\n]*/g, " ");
}

/**
 * Lint a cua-driver run_script body against sandbox, Chromium delivery, and state-delta pitfalls.
 */
export function validateRunScript(scriptText) {
  const code = stripComments(scriptText);
  const errors = [];

  if (/\bbring_to_front\b/.test(code)) {
    errors.push("Forbidden `bring_to_front` inside run_script sandbox (rejected at runtime).");
  }

  const eventRegex = /(include_screenshot\s*:\s*(true|false)|app\.query\s*\(|cua\.call\s*\(\s*["']click["']\s*,\s*\{[\s\S]*?\}\s*\)|app\.click\s*\(\s*\[)/g;
  let hasScreenshotFrame = false;
  let m;
  while ((m = eventRegex.exec(code)) !== null) {
    const tok = m[0];
    if (/include_screenshot\s*:\s*true/.test(tok)) {
      hasScreenshotFrame = true;
    } else if (/include_screenshot\s*:\s*false/.test(tok) || /app\.query\s*\(/.test(tok)) {
      hasScreenshotFrame = false;
    } else {
      const isCoordClick =
        /app\.click\s*\(\s*\[/.test(tok) ||
        (!/element_token\s*:/.test(tok) && /\bx\s*:/.test(tok) && /\by\s*:/.test(tok));
      if (isCoordClick && !hasScreenshotFrame) {
        errors.push(
          "Coordinate click without valid preceding screenshot_frame (broken by missing `include_screenshot: true` or cleared by `include_screenshot: false` / `app.query()`).",
        );
      }
    }
  }

  const keyCallRegex = /cua\.call\s*\(\s*["'](hotkey|press_key)["']\s*,\s*\{([\s\S]*?)\}\s*\)/g;
  let km;
  while ((km = keyCallRegex.exec(code)) !== null) {
    if (!/delivery_mode\s*:\s*["']foreground["']/.test(km[2])) {
      errors.push(
        `cua.call("${km[1]}", ...) requires \`delivery_mode: "foreground"\` on Chrome_WidgetWin_1 (omitting it fails on Windows Chromium).`,
      );
    }
  }

  if (/tree_markdown\s*\.\s*includes\s*\(\s*["'](?:https?:|login\.)/i.test(code)) {
    errors.push(
      "Anti-pattern `tree_markdown.includes(href)` matches unclicked link attributes; verify via before/after state delta (omnibox/docUrl/tabCount) instead.",
    );
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Build a 1-call closed-loop JS body (v2) with occlusion guard + 3-stage icon/sibling/href click ladder.
 */
export function buildClosedLoopRunScript(opts = {}) {
  const {
    pid,
    windowId,
    targetText,
    tabPrereq = null,
    deliveryMode = "foreground",
    dryRun = false,
    fallbackScreenshotPath = null,
    preferIcon = true,
    allowHrefFallback = true,
  } = opts;

  if (!pid || !windowId || !targetText) {
    throw new Error("buildClosedLoopRunScript requires { pid, windowId, targetText }.");
  }

  const cfg = {
    pid: Number(pid),
    windowId: Number(windowId),
    targetText: String(targetText),
    tabPrereq: tabPrereq ? String(tabPrereq) : null,
    deliveryMode: String(deliveryMode || "foreground"),
    dryRun: Boolean(dryRun),
    fallbackScreenshotPath: fallbackScreenshotPath ? String(fallbackScreenshotPath) : null,
    preferIcon: Boolean(preferIcon),
    allowHrefFallback: Boolean(allowHrefFallback),
  };

  return `const cfg = ${JSON.stringify(cfg)};
const CLICKABLE = new Set(["Group","Hyperlink","Button","ListItem","TabItem","MenuItem","RadioButton","CheckBox","TreeItem","SplitButton","ToggleButton","ComboBox","Edit"]);
const NO_WALK_CONTAINERS = new Set(["Pane","Window","Document","ToolBar","ScrollBar"]);

function parseNodes(treeMarkdown) {
  const nodes = [];
  const stack = [];
  for (const rawLine of String(treeMarkdown || "").split(/\\r?\\n/)) {
    const m = rawLine.match(/^(\\s*)-\\s+(?:\\[(\\d+)\\]\\s+)?([A-Za-z][A-Za-z0-9_]*)(?:\\s+"(.*?)"(?=\\s+\\[|$))?(.*)$/);
    if (!m) continue;
    const indent = m[1].length;
    const tail = m[5] || "";
    const am = tail.match(/actions=\\[([^\\]]*)\\]/);
    const idm = tail.match(/\\bid=([^\\s\\]]+)/);
    const hm = tail.match(/\\bhelp="([^"]*)"/);
    const vm = tail.match(/\\bvalue="([^"]*)"/);
    const value = vm ? vm[1] : null;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const n = {
      idx: nodes.length,
      parentIdx: parent ? parent.idx : null,
      indent,
      rowIndex: m[2] !== undefined ? Number(m[2]) : null,
      role: m[3],
      label: m[4] !== undefined ? m[4] : null,
      id: idm ? idm[1] : null,
      help: hm ? hm[1] : null,
      value,
      href: value && /^https?:\\/\\//i.test(value) ? value : null,
      actions: am ? am[1].split(",").map(s => s.trim()).filter(Boolean) : [],
      selected: /\\bselected=true\\b/.test(tail),
      line: rawLine,
      children: []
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
function collectDescClickables(nodes, root) {
  const out = [], q = [...root.children];
  while (q.length > 0) {
    const cur = nodes[q.shift()];
    if (!cur) continue;
    if (isClickable(cur)) out.push(cur);
    for (const c of cur.children) q.push(c);
  }
  return out;
}
function nodeMatches(n, qLower, exact) {
  const fields = [n.label, n.id, n.help].filter(v => v !== null && v !== "");
  return fields.some(f => exact ? f.toLowerCase() === qLower : f.toLowerCase().includes(qLower));
}
function resolveTargets(snapshotId, treeMarkdown, query, opts = {}) {
  const exact = Boolean(opts.exact);
  const rolePrefer = opts.rolePrefer || null;
  const preferIcon = opts.preferIcon !== undefined ? Boolean(opts.preferIcon) : cfg.preferIcon;
  const qLower = String(query || "").trim().toLowerCase();
  const nodes = parseNodes(treeMarkdown);
  const raw = [];
  for (const node of nodes) {
    if (node.id === "view_1012" || node.id === "view_1017") continue;
    if (NO_WALK_CONTAINERS.has(node.role) && node.rowIndex === null) continue;
    if (!nodeMatches(node, qLower, exact)) continue;
    let res = null, iconNode = null, textNode = null, href = node.href || null;
    if (node.rowIndex !== null && (isClickable(node) || node.role === rolePrefer)) {
      res = node;
      if (node.parentIdx !== null && (node.role === "Hyperlink" || node.role === "Button")) {
        const siblings = nodes[node.parentIdx].children.map(i => nodes[i]).filter(s => s.idx !== node.idx && isClickable(s));
        const isPureIcon = (s) => (!s.label || s.label === "") && s.role === node.role && s.children.every(ci => !nodes[ci].label || /^[\\ue000-\\uf8ff\\u200b]+$/.test(nodes[ci].label));
        const sibIcon = siblings.find(s => isPureIcon(s) && ((node.href && s.href === node.href) || (!node.href && !s.href))) || siblings.find(s => isPureIcon(s) && !s.href && !node.href);
        if (sibIcon) { iconNode = sibIcon; textNode = node; }
      }
    } else {
      const desc = collectDescClickables(nodes, node);
      if (node.rowIndex === null && desc.length > 0 && (node.role === "ListItem" || node.role === "Group")) {
        const matchDesc = desc.filter(d => nodeMatches(d, qLower, exact));
        const primary = matchDesc[0] || desc[0];
        res = primary;
        href = primary.href || href;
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
    let primaryNode = res, altNode = null;
    if (iconNode && textNode && iconNode.idx !== textNode.idx) {
      primaryNode = preferIcon ? iconNode : textNode;
      altNode = preferIcon ? textNode : iconNode;
    }
    const token = snapshotId + ":" + primaryNode.rowIndex;
    const altToken = altNode ? snapshotId + ":" + altNode.rowIndex : null;
    const iconToken = iconNode ? snapshotId + ":" + iconNode.rowIndex : (!primaryNode.label ? token : null);
    const dedupKey = (href && res.parentIdx !== null) ? ("p:" + res.parentIdx + "|h:" + href) : ("t:" + token);
    const score = (rolePrefer && (node.role === rolePrefer || primaryNode.role === rolePrefer) ? 2 : 0) + ((node.label || "").toLowerCase() === qLower || (node.id || "").toLowerCase() === qLower ? 2 : 0) + (node.rowIndex !== null && isClickable(node) ? 1 : 0);
    raw.push({
      dedupKey, token, altToken, iconToken, href,
      rowIndex: primaryNode.rowIndex,
      role: primaryNode.role,
      matchedId: node.id || null,
      label: (textNode && textNode.label) || node.label || primaryNode.label || node.id || node.line.trim(),
      selected: Boolean(primaryNode.selected || res.selected || node.selected),
      score
    });
  }
  const byKey = new Map();
  for (const r of raw) {
    const prev = byKey.get(r.dedupKey);
    if (!prev || r.score > prev.score) byKey.set(r.dedupKey, r);
    else if (prev && !prev.altToken && r.altToken) prev.altToken = r.altToken;
  }
  let out = Array.from(byKey.values()).map(({ dedupKey, ...rest }) => rest);
  if (rolePrefer) {
    const pref = out.filter(o => o.role === rolePrefer);
    if (pref.length > 0) out = pref;
  }
  const exactOut = out.filter(o => (o.label || "").toLowerCase() === qLower || (o.matchedId || "").toLowerCase() === qLower);
  if (exactOut.length > 0) out = exactOut;
  out.sort((a, b) => b.score - a.score);
  return out;
}
function captureSnap(st) {
  let addr = null, docUrl = null, tabCount = 0, selectedTab = null, addrToken = null, seenDoc = false;
  for (const line of String(st.tree_markdown || "").split(/\\r?\\n/)) {
    if (line.includes("id=view_1012") || line.includes("id=view_1017")) {
      const m = line.match(/\\bvalue="([^"]*)"/);
      const rm = line.match(/\\[(\\d+)\\]/);
      if (m) addr = m[1];
      if (rm) addrToken = st.snapshot_id + ":" + rm[1];
    } else if (!addrToken && /\\bEdit\\s+"[^"]*(?:Address and search bar|地址和搜索栏|Address)[^"]*"/i.test(line)) {
      const m = line.match(/\\bvalue="([^"]*)"/);
      const rm = line.match(/\\[(\\d+)\\]/);
      if (m && addr === null) addr = m[1];
      if (rm) addrToken = st.snapshot_id + ":" + rm[1];
    }
    if (line.includes("Document") && line.includes("id=RootWebArea")) {
      seenDoc = true;
      if (!docUrl) {
        const m = line.match(/\\bvalue="([^"]*)"/);
        if (m) docUrl = m[1];
      }
    }
    if ((line.includes("TabItem") && line.includes("id=view_20")) || (!seenDoc && /\\bTabItem\\b/.test(line))) {
      tabCount++;
      if (/\\bselected=true\\b/.test(line)) {
        const tm = line.match(/TabItem\\s+"(.*?)"(?:\\s+\\[|$)/);
        if (tm) selectedTab = tm[1];
      }
    }
  }
  return { addr, docUrl, tabCount, selectedTab, addrToken, rev: st.ui_tree_revision };
}
function hasNavigatedOrChanged(cur, pre) {
  return Boolean(
    (cur.addr && cur.addr !== pre.addr) ||
    (cur.docUrl && cur.docUrl !== pre.docUrl) ||
    cur.tabCount > pre.tabCount ||
    (cur.selectedTab && cur.selectedTab !== pre.selectedTab)
  );
}
async function readState(maxEl = 500) {
  return await cua.call("get_window_state", {
    pid: cfg.pid,
    window_id: cfg.windowId,
    include_screenshot: false,
    max_elements: maxEl,
    timeout_ms: 3000
  });
}

const wins = await cua.listWindows({ pid: cfg.pid });
const win = wins.find(w => w.window_id === cfg.windowId);
if (!win) {
  return { ok: false, reason: "window_not_found", pid: cfg.pid, windowId: cfg.windowId };
}
if (win.minimized || (win.bounds && win.bounds.x <= -30000)) {
  return { ok: false, reason: "window_minimized", pid: cfg.pid, windowId: cfg.windowId, bounds: win.bounds };
}

let st = await readState(500);
const isChromium = /chrome|msedge/i.test(win.app_name || "");
const initSnap = captureSnap(st);
const isBlankTab = /New Tab|新标签页|about:blank/i.test(initSnap.selectedTab || "");
const hasRootDoc = /Document\\s+"[^"]*"[^\\n]*id=RootWebArea/.test(st.tree_markdown || "");
if (isChromium && !isBlankTab && !hasRootDoc && (st.total_element_count || 0) < 55) {
  return {
    ok: false,
    reason: "chromium_occluded_no_dom",
    pid: cfg.pid,
    windowId: cfg.windowId,
    windowTitle: st.window_title,
    totalElements: st.total_element_count,
    hint: "Target Chromium window is occluded behind maximized foreground app; unocclude via win32-guard or unocclude_hwnd.ps1 first."
  };
}

if (cfg.tabPrereq) {
  const tabs = resolveTargets(st.snapshot_id, st.tree_markdown, cfg.tabPrereq, { rolePrefer: "TabItem" });
  if (tabs.length >= 1 && !tabs[0].selected) {
    await cua.call("click", { pid: cfg.pid, window_id: cfg.windowId, element_token: tabs[0].token, delivery_mode: cfg.deliveryMode });
    for (let t = 0; t < 4; t++) {
      await cua.sleep(250);
      st = await readState(500);
      const afterTabs = resolveTargets(st.snapshot_id, st.tree_markdown, cfg.tabPrereq, { rolePrefer: "TabItem" });
      if (afterTabs[0] && afterTabs[0].selected) break;
    }
  }
}

const candidates = resolveTargets(st.snapshot_id, st.tree_markdown, cfg.targetText);
if (candidates.length > 1) {
  return { ok: false, reason: "ambiguous_targets", targetText: cfg.targetText, candidates };
}
if (cfg.dryRun) {
  return {
    ok: true,
    dryRun: true,
    windowTitle: st.window_title,
    snapshotId: st.snapshot_id,
    totalElements: st.total_element_count,
    resolvedCount: candidates.length,
    resolved: candidates[0] || null
  };
}
if (candidates.length === 0) {
  if (cfg.fallbackScreenshotPath) {
    const fs = await cua.call("get_window_state", {
      pid: cfg.pid,
      window_id: cfg.windowId,
      include_screenshot: true,
      screenshot_out_file: cfg.fallbackScreenshotPath,
      max_elements: 400,
      timeout_ms: 3500
    });
    return {
      ok: false,
      reason: "target_not_in_uia_tree",
      targetText: cfg.targetText,
      screenshotPath: fs.screenshot_file_path,
      screenshotWidth: fs.screenshot_width,
      screenshotHeight: fs.screenshot_height,
      windowTitle: fs.window_title
    };
  }
  return { ok: false, reason: "target_not_in_uia_tree", targetText: cfg.targetText, totalElements: st.total_element_count };
}

const target = candidates[0];
const preSnap = captureSnap(st);
let stageUsed = "stage1_primary_click";

await cua.call("click", {
  pid: cfg.pid,
  window_id: cfg.windowId,
  element_token: target.token,
  delivery_mode: cfg.deliveryMode
});

let curSnap = preSnap;
for (let i = 0; i < 3; i++) {
  await cua.sleep(250);
  st = await readState(350);
  curSnap = captureSnap(st);
  if (hasNavigatedOrChanged(curSnap, preSnap)) break;
}

if (!hasNavigatedOrChanged(curSnap, preSnap) && target.altToken) {
  const retryCands = resolveTargets(st.snapshot_id, st.tree_markdown, cfg.targetText, { preferIcon: !cfg.preferIcon });
  const retryTok = retryCands[0]?.token;
  if (retryTok) {
    stageUsed = "stage2_sibling_retry";
    await cua.call("click", { pid: cfg.pid, window_id: cfg.windowId, element_token: retryTok, delivery_mode: cfg.deliveryMode });
    for (let k = 0; k < 3; k++) {
      await cua.sleep(250);
      st = await readState(350);
      curSnap = captureSnap(st);
      if (hasNavigatedOrChanged(curSnap, preSnap)) break;
    }
  }
}

if (!hasNavigatedOrChanged(curSnap, preSnap) && cfg.allowHrefFallback && target.href && curSnap.addrToken) {
  stageUsed = "stage3_href_omnibox_fallback";
  await cua.call("set_value", { pid: cfg.pid, window_id: cfg.windowId, element_token: curSnap.addrToken, value: target.href });
  await cua.call("click", { pid: cfg.pid, window_id: cfg.windowId, element_token: curSnap.addrToken, delivery_mode: "foreground" });
  await cua.call("press_key", { pid: cfg.pid, window_id: cfg.windowId, key: "return", delivery_mode: "foreground" });
  for (let h = 0; h < 6; h++) {
    await cua.sleep(300);
    st = await readState(350);
    curSnap = captureSnap(st);
    if (curSnap.docUrl && curSnap.docUrl !== preSnap.docUrl && st.total_element_count > 55) break;
  }
}

if (curSnap.addr && preSnap.addr && curSnap.addr !== preSnap.addr && curSnap.docUrl === preSnap.docUrl) {
  await cua.sleep(400);
  st = await readState(350);
  curSnap = captureSnap(st);
}
let didReload = false;
if (curSnap.addr && preSnap.addr && curSnap.addr !== preSnap.addr && curSnap.docUrl === preSnap.docUrl) {
  const reloads = resolveTargets(st.snapshot_id, st.tree_markdown, "Reload", { rolePrefer: "Button", exact: true });
  if (reloads.length >= 1) {
    didReload = true;
    await cua.call("click", { pid: cfg.pid, window_id: cfg.windowId, element_token: reloads[0].token, delivery_mode: cfg.deliveryMode });
    for (let j = 0; j < 7; j++) {
      await cua.sleep(350);
      st = await readState(350);
      const afterReload = captureSnap(st);
      if (afterReload.docUrl && afterReload.docUrl !== preSnap.docUrl && st.total_element_count > 60) break;
    }
  }
}

const finalSnap = captureSnap(st);
return {
  ok: true,
  stageUsed,
  clicked: target,
  preAddr: preSnap.addr,
  preUrl: preSnap.docUrl,
  finalAddr: finalSnap.addr,
  finalDocUrl: finalSnap.docUrl,
  reloadedStalledSpa: didReload,
  windowTitle: st.window_title,
  snapshotId: st.snapshot_id,
  totalElements: st.total_element_count
};`;
}

/**
 * Compile a multi-step UIA pipeline into 1 compact single-call run_script (v4).
 * Defaults to backgroundFirst: true and supports Chrome view_1012, Edge view_1017,
 * hybrid native_uia steps, and restoreFocus option forwarding.
 */
export function buildMultiStepPipelineScript(pipelineSpec = {}) {
  const {
    pid,
    windowId,
    steps = [],
    unocclude = false,
    inlinePrelude = true,
    allowHrefFallback = true,
    backgroundFirst = true,
    restoreFocus,
  } = pipelineSpec;

  if (!pid || !windowId || !Array.isArray(steps) || steps.length === 0) {
    throw new Error("buildMultiStepPipelineScript requires { pid, windowId, steps: [...] }.");
  }

  const p = Number(pid);
  const w = Number(windowId);
  const prefix = unocclude ? `/* @unocclude:${w} */\n` : "";
  const pipeOpts = {
    backgroundFirst: Boolean(backgroundFirst),
    allowHrefFallback: Boolean(allowHrefFallback),
  };
  if (restoreFocus !== undefined) {
    pipeOpts.restoreFocus = Boolean(restoreFocus);
  }

  if (!inlinePrelude) {
    return `${prefix}return await fastExt.runPipeline(${p}, ${w}, ${JSON.stringify(steps)}, ${JSON.stringify(pipeOpts)});`;
  }

  const standaloneRuntime = `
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
    if (n.actions.includes("invoke") || n.actions.includes("select")) return true;
    if (n.actions.length === 1 && n.actions[0] === "text") return false;
    return CLICKABLE.has(n.role);
  }
  function descClickables(nodes, root) {
    const out = [], q = [...root.children];
    while (q.length > 0) {
      const c = nodes[q.shift()]; if (!c) continue;
      if (isClickable(c)) out.push(c);
      for (const ch of c.children) q.push(ch);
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
    if (!/Allow remote debugging|允许远程调试/i.test(String(st.tree_markdown || ""))) return st;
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
})();`;

  return `${prefix}${standaloneRuntime}\nreturn await fastExt.runPipeline(${p}, ${w}, ${JSON.stringify(steps)}, ${JSON.stringify(pipeOpts)});`;
}

function assert(cond, msg, results) {
  results.push({ ok: Boolean(cond), msg });
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

export function runSelfTest() {
  const results = [];
  const sampleTree = [
    `- Window "Course Portal - Google Chrome"`,
    `  - [7] Edit "Address and search bar" [value="portal.example.edu/v2/web/index" id=view_1012 actions=[set_value,text]]`,
    `  - [27] Document "Course Portal" [value="https://portal.example.edu/v2/web/index" id=RootWebArea actions=[set_value,text,scroll]]`,
    `    - [28] Group [actions=[invoke]]`,
    `      - [33] Group [id=showDownloadCenter actions=[invoke]]`,
    `        - [34] Text "" [actions=[text]]`,
    `    - [38] Group [actions=[invoke]]`,
    `        - [39] TabItem "Teaching" [id=tab-teacher selected=false actions=[select]]`,
    `        - [40] TabItem "Enrolled" [id=tab-student selected=true actions=[select]]`,
    `      - Pane "Enrolled" [id=pane-student]`,
    `        - [68] Group [actions=[invoke,scroll]]`,
    `          - Text "JAVA软件工程课程设计"`,
    `          - [69] Text "Instructor A" [actions=[text]]`,
    `          - [71] Text "2026-CS101-01" [actions=[text]]`,
    `        - [83] Group [actions=[invoke,scroll]]`,
    `          - Text "JAVA语言程序设计"`,
    `          - [84] Text "Instructor B" [actions=[text]]`,
  ].join("\n");

  const portalNavTree = [
    `- Window "Campus Hub - Google Chrome"`,
    `  - [7] Edit "Address and search bar" [value="campus.example.edu" id=view_1012 actions=[set_value,text]]`,
    `  - [27] Document "Campus Hub" [value="https://campus.example.edu/" id=RootWebArea actions=[set_value,text,scroll]]`,
    `    - [28] Group [actions=[invoke]]`,
    `      - ListItem "Sign In / Register" [id=notLogin]`,
    `        - [38] Hyperlink [value="https://login.example.edu/?origin=portal" actions=[invoke,set_value]]`,
    `        - [39] Hyperlink "登录" [value="https://login.example.edu/?origin=portal" actions=[invoke,set_value]]`,
    `        - [40] Hyperlink "注册" [value="https://login.example.edu/register?origin=portal" actions=[invoke,set_value]]`,
  ].join("\n");

  // 1. Unnumbered static text inside [68] Group resolves to s00000021:68
  const singleJava = resolveTokenFromTree("s00000021", sampleTree, "JAVA软件工程课程设计");
  assert(
    singleJava.length === 1 && singleJava[0].token === "s00000021:68" && singleJava[0].role === "Group",
    "Unnumbered - Text inside [68] Group resolves to ancestor token s00000021:68",
    results,
  );

  // 2. Ambiguous query matches two distinct cards [68] and [83]
  const twoJava = resolveTokenFromTree("s00000021", sampleTree, "JAVA");
  assert(
    twoJava.length === 2 && twoJava[0].token === "s00000021:68" && twoJava[1].token === "s00000021:83",
    "Ambiguous 'JAVA' query finds exactly 2 deduplicated cards (68 and 83)",
    results,
  );

  // 3. TabItem "Enrolled" ignores unnumbered Pane "Enrolled" container
  const studentTab = resolveTokenFromTree("s00000021", sampleTree, "Enrolled", { rolePrefer: "TabItem" });
  assert(
    studentTab.length === 1 && studentTab[0].token === "s00000021:40" && studentTab[0].selected === true,
    "TabItem query ignores Pane container and resolves [40]",
    results,
  );

  // 4. Linter catches bring_to_front
  const badBring = validateRunScript(`await cua.call("bring_to_front", { pid: 1, window_id: 2 });`);
  assert(!badBring.valid && badBring.errors[0].includes("bring_to_front"), "Linter rejects bring_to_front inside run_script", results);

  // 5. Linter catches include_screenshot: false wiping screenshot_frame before coordinate click
  const badCoord = validateRunScript(`
    await cua.call("get_window_state", { include_screenshot: true });
    await cua.call("get_window_state", { include_screenshot: false });
    await cua.call("click", { pid: 1, window_id: 2, x: 100, y: 200 });
  `);
  assert(!badCoord.valid, "Linter catches coordinate click after include_screenshot: false", results);

  // 6. Linter catches app.query wiping screenshot_frame before coordinate click
  const badQuery = validateRunScript(`
    await cua.call("get_window_state", { include_screenshot: true });
    await app.query({ name: "foo" });
    await cua.call("click", { pid: 1, window_id: 2, x: 100, y: 200 });
  `);
  assert(!badQuery.valid, "Linter catches coordinate click after app.query()", results);

  // 7. Model router picks fastest tier without sacrificing visual/codegen quality
  const rDirect = selectFastModel({ surface: "external_browser", steps: 1, needsScreenshot: false, parentContextTokens: 12000, planModeActive: true });
  const rVisual = selectFastModel({ surface: "external_browser", steps: 2, needsScreenshot: true, parentContextTokens: 55000 });
  const rSdkImg = selectFastModel({ runtime: "gemini_sdk", needsScreenshot: true });
  const rSdkDec = selectFastModel({ runtime: "gemini_sdk", surface: "decision", needsCodegen: false, needsScreenshot: false, decisionMode: true });
  assert(
    rDirect.route === "direct_single_call_js" &&
      rDirect.planModeAction === "instant_one_sentence_exit" &&
      rVisual.model === "flash" &&
      rSdkImg.model === "gemini-4-hydrogen" &&
      rSdkDec.model === "gemini-decision-1",
    "Model router enforces zero-loss fast routing across Antigravity and Gemini SDK modes",
    results,
  );

  // 8. Generated closed-loop run_script passes linter cleanly and guards minimized bounds (-31990)
  const gen = buildClosedLoopRunScript({
    pid: 8776,
    windowId: 329682,
    targetText: "Learning Content",
    tabPrereq: null,
    dryRun: true,
  });
  const genCheck = validateRunScript(gen);
  assert(
    genCheck.valid && gen.includes("bounds.x <= -30000") && gen.includes("reloadedStalledSpa"),
    "buildClosedLoopRunScript passes validateRunScript with minimized guard and SPA stall recovery",
    results,
  );

  // 9. Portal ListItem "Sign In / Register" merges unlabeled icon [38] + text [39] into 1 candidate with altToken + href
  const loginRes = resolveTokenFromTree("s00000045", portalNavTree, "登录");
  assert(
    loginRes.length === 1 &&
      loginRes[0].iconToken === "s00000045:38" &&
      loginRes[0].token === "s00000045:38" &&
      loginRes[0].altToken === "s00000045:39" &&
      loginRes[0].href === "https://login.example.edu/?origin=portal",
    "Portal icon [38] + text [39] merge into 1 candidate exposing iconToken, altToken, and href",
    results,
  );

  // 10. Unlabeled icon container queried by id=showDownloadCenter resolves to [33]
  const dlIcon = resolveTokenFromTree("s00000021", sampleTree, "showDownloadCenter");
  assert(
    dlIcon.length === 1 && dlIcon[0].token === "s00000021:33" && dlIcon[0].role === "Group",
    "Unlabeled icon container [33] with id=showDownloadCenter resolves directly to s00000021:33",
    results,
  );

  // 11. Linter rejects hotkey without delivery_mode: "foreground"
  const badHotkey = validateRunScript(`await cua.call("hotkey", { pid: 1, window_id: 2, keys: ["ctrl", "l"] });`);
  assert(!badHotkey.valid && badHotkey.errors.some((e) => e.includes("hotkey")), "Linter rejects hotkey without delivery_mode: foreground", results);

  // 12. Linter rejects tree_markdown.includes("https://login...") false-positive check
  const badDelta = validateRunScript(`if (!st.tree_markdown.includes("https://login.example.edu")) { await cua.call("sleep", {}); }`);
  assert(!badDelta.valid && badDelta.errors.some((e) => e.includes("state delta")), "Linter rejects tree_markdown.includes(href) anti-pattern", results);

  // 13. v2 buildClosedLoopRunScript contains occlusion fast-detect + Stage 1/2/3 ladder & passes validateRunScript
  const genV2 = buildClosedLoopRunScript({
    pid: 8776,
    windowId: 329682,
    targetText: "登录",
    dryRun: false,
    allowHrefFallback: true,
  });
  const genV2Check = validateRunScript(genV2);
  assert(
    genV2Check.valid &&
      genV2.includes("chromium_occluded_no_dom") &&
      genV2.includes("stage2_sibling_retry") &&
      genV2.includes("stage3_href_omnibox_fallback") &&
      genV2.includes("allowHrefFallback"),
    "v2 buildClosedLoopRunScript includes occlusion guard and 3-stage click ladder and passes validateRunScript",
    results,
  );

  // 14. v3 selectFastModel routes multi-step UIA (<=6 steps, <=80K ctx, no screenshot) to direct_single_call_pipeline
  const rPipe = selectFastModel({
    surface: "external_browser",
    steps: 5,
    needsScreenshot: false,
    parentContextTokens: 45000,
  });
  assert(
    rPipe.route === "direct_single_call_pipeline" && rPipe.useFastExt === true && rPipe.model === "active_executor",
    "v3 selectFastModel routes <=6-step pure-UIA flows to direct_single_call_pipeline without subagent overhead",
    results,
  );

  // 15. v3 buildMultiStepPipelineScript standalone uses click+ctrl+a+type_text on web input, handles modal cancel & adaptive poll, and passes linter
  const pipeStandalone = buildMultiStepPipelineScript({
    pid: 20656,
    windowId: 597366,
    steps: [
      { action: "open_url", url: "http://127.0.0.1:18923/portal?run=test" },
      { action: "click", query: "Enter Workspace" },
      { action: "type", query: "Search Courses", text: "Java" },
      { action: "read_text", key: "out" },
    ],
    inlinePrelude: true,
  });
  const pipeLint = validateRunScript(pipeStandalone);
  assert(
    pipeLint.valid &&
      pipeStandalone.includes("dismissModal") &&
      pipeStandalone.includes("[60, 100, 160, 240]") &&
      pipeStandalone.includes('"type_text"') &&
      !pipeStandalone.includes('cua.call("set_value", { pid, window_id: wid, element_token: cands'),
    "v3 standalone pipeline avoids set_value on HTML inputs, handles modal cancel & adaptive poll, and passes linter",
    results,
  );

  // 16. v3 compact fastExt mode generates <400B script with @unocclude directive
  const pipeFastExt = buildMultiStepPipelineScript({
    pid: 8776,
    windowId: 329682,
    steps: [{ action: "click", query: "Learning Content" }],
    inlinePrelude: false,
    unocclude: true,
  });
  assert(
    pipeFastExt.length < 400 &&
      pipeFastExt.includes("/* @unocclude:329682 */") &&
      pipeFastExt.includes("fastExt.runPipeline(8776, 329682") &&
      validateRunScript(pipeFastExt).valid,
    "v3 fastExt mode emits tiny <400B script with @unocclude directive",
    results,
  );

  // 17. Exact label match collapses loose prose sentence mentions without hurting ambiguous substring queries
  const portalHintTree = [
    `- Document "Academic Portal" [id=RootWebArea]`,
    `  - [2] Button "Please click the top-right Enter Workspace icon to open course analytics." [actions=[invoke]]`,
    `  - Group "Enter Workspace" [id=entryWrap]`,
    `    - [13] Hyperlink [value="http://127.0.0.1:18923/portal#/workspace" actions=[invoke]]`,
    `    - [14] Hyperlink "Enter Workspace" [value="http://127.0.0.1:18923/portal#/workspace" actions=[invoke]]`,
  ].join("\n");
  const entryRes = resolveTokenFromTree("s00000002", portalHintTree, "Enter Workspace");
  assert(
    entryRes.length === 1 && entryRes[0].token === "s00000002:13" && entryRes[0].altToken === "s00000002:14",
    "Exact label match 'Enter Workspace' eliminates instructional prose false ambiguity",
    results,
  );

  // 18. Edit input never pairs with adjacent unlabeled card Group sibling
  const editCardTree = [
    `- Pane "Enrolled" [id=pane-student]`,
    `  - [17] Edit "Search Courses" [id=courseSearch help="Search Courses" actions=[set_value,text]]`,
    `  - [18] Group [actions=[invoke]]`,
    `    - [19] Text "Algorithms (3)" [actions=[text]]`,
    `    - [20] Text "Instructor C" [actions=[text]]`,
  ].join("\n");
  const editRes = resolveTokenFromTree("s0000008a", editCardTree, "Search Courses", { rolePrefer: "Edit" });
  assert(
    editRes.length === 1 && editRes[0].token === "s0000008a:17" && editRes[0].role === "Edit" && !editRes[0].iconToken,
    "Edit input 'Search Courses' resolves strictly to [17] Edit without pairing sibling [18] card Group",
    results,
  );

  // 19. Edge view_1017 omnibox detection (excluded by resolveTokenFromTree, captured by snapInfoFromTree)
  const edgeTree = [
    `- Window "Portal Docs - Microsoft Edge"`,
    `  - [4] TabItem "Portal Docs" [id=edge-tab-1 selected=true actions=[select]]`,
    `  - [9] Edit "Address and search bar" [value="https://docs.example.edu/guide" id=view_1017 actions=[set_value,text]]`,
    `  - [22] Document "Portal Docs" [value="https://docs.example.edu/guide" id=RootWebArea actions=[scroll]]`,
    `    - [25] Hyperlink "Address and search bar" [value="https://docs.example.edu/search" actions=[invoke]]`,
  ].join("\n");
  const edgeSnap = snapInfoFromTree("s00000090", edgeTree, 12);
  const edgeLink = resolveTokenFromTree("s00000090", edgeTree, "view_1017");
  assert(
    edgeSnap.addrToken === "s00000090:9" &&
      edgeSnap.addr === "https://docs.example.edu/guide" &&
      edgeSnap.tabCount === 1 &&
      edgeSnap.selectedTab === "Portal Docs" &&
      edgeLink.length === 0,
    "Edge view_1017 omnibox is captured by snapInfoFromTree and excluded by resolveTokenFromTree",
    results,
  );

  // 20. Background-first fastExt click path defaults to true, polls [50, 90] ms, and passes linter
  const bgPipe = buildMultiStepPipelineScript({
    pid: 4100,
    windowId: 12345,
    steps: [{ action: "click", query: "Next" }],
    inlinePrelude: true,
  });
  const bgFastExt = buildMultiStepPipelineScript({
    pid: 4100,
    windowId: 12345,
    steps: [{ action: "click", query: "Next" }],
    inlinePrelude: false,
    backgroundFirst: false,
  });
  assert(
    bgPipe.includes('delivery_mode: "background"') &&
      bgPipe.includes("[50, 90]") &&
      bgPipe.includes('deliveryUsed: "background"') &&
      bgPipe.includes('"backgroundFirst":true') &&
      validateRunScript(bgPipe).valid &&
      bgFastExt.includes('"backgroundFirst":false'),
    "Background-first fastExt click path tries background click + [50, 90] ms poll before foreground fallback",
    results,
  );

  // 21. Unocclude + restoreFocus option handling stays compact (< 400 B) and passes linter
  const restorePipe = buildMultiStepPipelineScript({
    pid: 4100,
    windowId: 12345,
    steps: [{ action: "click", query: "Dashboard" }],
    unocclude: true,
    inlinePrelude: false,
    restoreFocus: true,
  });
  assert(
    restorePipe.length < 400 &&
      restorePipe.includes("/* @unocclude:12345 */") &&
      restorePipe.includes('"restoreFocus":true') &&
      restorePipe.includes('"backgroundFirst":true') &&
      validateRunScript(restorePipe).valid,
    "Unocclude + restoreFocus pipeline emits <400B script with @unocclude and restoreFocus option",
    results,
  );

  // 22. Hybrid native_uia step contract compiles cleanly and passes linter
  const hybridPipe = buildMultiStepPipelineScript({
    pid: 4100,
    windowId: 12345,
    steps: [
      { action: "click", query: "Upload" },
      { action: "native_uia", tool: "type_text", args: { text: "report.pdf" } },
      { action: "native_uia", query: "Open" },
    ],
    inlinePrelude: true,
  });
  assert(
    hybridPipe.includes('s.action === "native_uia"') &&
      hybridPipe.includes('"action":"native_uia"') &&
      validateRunScript(hybridPipe).valid,
    "Hybrid native_uia step contract compiles inside fastExt.runPipeline and passes validateRunScript",
    results,
  );

  // 23. Toggle button switch with actions=[toggle,set_value] wins over static Text sibling with same label
  const toggleTree = [
    `- Window "Extensions - Microsoft Edge"`,
    `  - [17] Document "扩展" [value="edge://extensions/" id=RootWebArea]`,
    `    - [22] Text "开发人员模式" [actions=[text]]`,
    `    - [23] Button "开发人员模式" [id=dev-switch selected=false actions=[toggle,set_value]]`,
  ].join("\n");
  const toggleRes = resolveTokenFromTree("s00000100", toggleTree, "开发人员模式");
  assert(
    toggleRes.length === 1 && toggleRes[0].token === "s00000100:23" && toggleRes[0].role === "Button",
    "Toggle switch [23] Button (actions=[toggle]) resolves uniquely without static [22] Text ambiguity",
    results,
  );

  const passedCount = results.filter((r) => r.ok).length;
  return { ok: results.length > 0 && passedCount === results.length, total: results.length, passed: passedCount, results };
}

// CLI entrypoint
if (
  process.argv[1] &&
  (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` ||
    process.argv[1].endsWith("fast_click_helper.mjs"))
) {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    try {
      const summary = runSelfTest();
      console.log(JSON.stringify(summary, null, 2));
      process.exit(summary.ok ? 0 : 1);
    } catch (err) {
      console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }, null, 2));
      process.exit(1);
    }
  } else if (args.includes("--emit-pipeline")) {
    const readFlag = (flag) => {
      const fi = args.indexOf(flag);
      return fi >= 0 && args[fi + 1] && !args[fi + 1].startsWith("--") ? args[fi + 1] : null;
    };
    let steps = [];
    const stepsFile = readFlag("--steps-file");
    const stepsJson = readFlag("--steps-json");
    if (stepsFile) {
      const fs = await import("node:fs");
      steps = JSON.parse(fs.readFileSync(stepsFile, "utf8"));
    } else if (stepsJson) {
      steps = JSON.parse(stepsJson);
    }
    const backgroundFirst = args.includes("--no-background-first") ? false : true;
    const script = buildMultiStepPipelineScript({
      pid: Number(readFlag("--pid")),
      windowId: Number(readFlag("--window-id")),
      steps,
      unocclude: args.includes("--unocclude"),
      inlinePrelude: !args.includes("--fastext"),
      allowHrefFallback: !args.includes("--no-href-fallback"),
      backgroundFirst,
      ...(args.includes("--restore-focus") ? { restoreFocus: true } : {}),
    });
    const lint = validateRunScript(script);
    if (!lint.valid) {
      console.error(JSON.stringify(lint, null, 2));
      process.exit(1);
    }
    process.stdout.write(script);
  } else if (args.includes("--emit")) {
    const idx = args.indexOf("--emit");
    const nextArg = args[idx + 1];
    let opts = {};
    if (nextArg && !nextArg.startsWith("--")) {
      opts = JSON.parse(nextArg);
    } else {
      const readFlag = (flag) => {
        const fi = args.indexOf(flag);
        return fi >= 0 && args[fi + 1] && !args[fi + 1].startsWith("--") ? args[fi + 1] : null;
      };
      opts = {
        pid: readFlag("--pid") ? Number(readFlag("--pid")) : undefined,
        windowId: readFlag("--window-id") ? Number(readFlag("--window-id")) : undefined,
        targetText: readFlag("--target") || undefined,
        tabPrereq: readFlag("--tab") || null,
        deliveryMode: readFlag("--delivery") || "foreground",
        dryRun: args.includes("--dry-run"),
        fallbackScreenshotPath: readFlag("--screenshot") || null,
        preferIcon: !args.includes("--no-prefer-icon"),
        allowHrefFallback: !args.includes("--no-href-fallback"),
      };
    }
    const script = buildClosedLoopRunScript(opts);
    const lint = validateRunScript(script);
    if (!lint.valid) {
      console.error(JSON.stringify(lint, null, 2));
      process.exit(1);
    }
    process.stdout.write(script);
  }
}
