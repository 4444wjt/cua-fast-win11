const ALARM_NAME = "cua-fast-bridge-keepalive";
const RECONNECT_BACKOFF_MS = [300, 800, 2000];
const PING_INTERVAL_MS = 15000;
const WAIT_TEXT_BACKOFF_MS = [25, 50, 100, 180, 300, 450, 600];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let activeSocket = null;
let pingTimer = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let isConnecting = false;

function isRestrictedUrlScheme(url) {
  return /^(chrome|edge|devtools|chrome-extension|file):/i.test(String(url || "").trim());
}

function isInternalBrowserUrl(url) {
  return /^(chrome|edge|devtools|chrome-extension|about):/i.test(String(url || "").trim());
}

function matchesPattern(text, pattern) {
  if (!pattern) return true;
  const value = String(text || "");
  const raw = String(pattern);
  const regexLiteral = /^\/(.+)\/([gimsuy]*)$/.exec(raw);
  if (regexLiteral) {
    try {
      return new RegExp(regexLiteral[1], regexLiteral[2] || "i").test(value);
    } catch {
      return false;
    }
  }
  if (value.toLowerCase().includes(raw.toLowerCase())) {
    return true;
  }
  try {
    return new RegExp(raw, "i").test(value);
  } catch {
    return false;
  }
}

export async function loadBridgeConfig() {
  const url = chrome.runtime.getURL("bridge-config.json");
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`Failed to fetch bridge-config.json: ${res.status}`);
  }
  const cfg = await res.json();
  if (!cfg || !cfg.host || !cfg.port || !cfg.token) {
    throw new Error("Invalid bridge-config.json payload");
  }
  return cfg;
}

function clearTimers() {
  if (pingTimer !== null) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  const idx = Math.min(reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1);
  const delay = RECONNECT_BACKOFF_MS[idx];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBridge(false);
  }, delay);
}

function ensureKeepAliveAlarm() {
  try {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  } catch {}
}

function sendSocketJson(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(payload));
  return true;
}

function withTimeout(promise, ms, reason = "extension_api_timeout") {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(reason)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

async function runInTab(tabId, func, args = [], timeoutMs = 2500) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const results = await withTimeout(
        chrome.scripting.executeScript({
          target: { tabId },
          func,
          args,
        }),
        timeoutMs,
        "execute_script_timeout",
      );
      return results?.[0]?.result;
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err || "");
      if (
        attempt < 2 &&
        /Frame with ID 0 was removed|frame was removed|No frame with id|Cannot access contents/i.test(msg)
      ) {
        await sleep(200);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function wakeTabIfNeeded(tabId, timeoutMs = 6000) {
  let info = await withTimeout(chrome.tabs.get(tabId), 2000, "tabs_get_timeout");
  const url = info?.url || info?.pendingUrl || "";
  if (isInternalBrowserUrl(url)) return info;

  let needsWake = Boolean(info?.discarded);
  if (!needsWake && /^https?:\/\//i.test(url)) {
    try {
      const alive = await runInTab(tabId, () => true, [], 800);
      if (alive !== true) needsWake = true;
    } catch (err) {
      if (String(err?.message || "").includes("execute_script_timeout")) {
        needsWake = true;
      }
    }
  }

  if (!needsWake) {
    return info;
  }

  await withTimeout(chrome.tabs.reload(tabId), 3000, "tabs_reload_timeout");
  const reloadStartedAt = Date.now();
  await sleep(250);
  const deadline = reloadStartedAt + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      info = await withTimeout(chrome.tabs.get(tabId), 1500, "tabs_get_timeout");
      const curUrl = info?.url || "";
      if (
        /^https?:\/\//i.test(curUrl) &&
        !isInternalBrowserUrl(curUrl) &&
        (info?.status === "complete" || Date.now() - reloadStartedAt >= 1500)
      ) {
        const ready = await runInTab(tabId, pageReadyCheck, [], 1200);
        if (ready === true) {
          await sleep(120);
          return info;
        }
      }
    } catch {}
    await sleep(60);
  }
  return await withTimeout(chrome.tabs.get(tabId), 1500, "tabs_get_timeout");
}

async function waitForTabHttpReady(tabId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      const info = await chrome.tabs.get(tabId);
      const url = info?.url || "";
      if (/^https?:\/\//i.test(url) && !isInternalBrowserUrl(url) && info.status !== "loading") {
        return info;
      }
    } catch {}
    await sleep(40);
  }
  return await chrome.tabs.get(tabId);
}

async function resolveTargetTabId(req) {
  if (Number.isInteger(req?.tabId)) {
    let existing = null;
    try {
      existing = await withTimeout(chrome.tabs.get(req.tabId), 2000, "tabs_get_timeout");
    } catch {
      throw new Error(`tab_not_found:${req.tabId}`);
    }
    if (existing && Number.isInteger(existing.id)) {
      await wakeTabIfNeeded(existing.id);
      return { tabId: existing.id, createdUrl: null };
    }
    throw new Error(`tab_not_found:${req.tabId}`);
  }

  const firstStep = Array.isArray(req?.steps) ? req.steps[0] : null;
  const firstOpenUrl =
    firstStep?.action === "open_url" &&
    typeof firstStep.url === "string" &&
    !isRestrictedUrlScheme(firstStep.url)
      ? firstStep.url
      : null;

  if (firstStep?.action === "close_tab" && firstStep?.urlPattern) {
    return {
      tabId: null,
      createdUrl: null,
    };
  }

  if (firstOpenUrl && firstStep?.newTab === true) {
    const created = await chrome.tabs.create({
      url: firstOpenUrl,
      active: false,
    });
    return {
      tabId: created.id,
      createdUrl: firstOpenUrl,
    };
  }

  const findMatchingTab = (allTabs) => {
    if (req?.urlPattern || req?.windowTitle) {
      const matched = allTabs.find((t) => {
        const candidateUrl = !isInternalBrowserUrl(t.url) ? t.url : t.pendingUrl || "";
        if (!candidateUrl || isInternalBrowserUrl(candidateUrl)) return false;
        const urlOk = req.urlPattern ? matchesPattern(candidateUrl, req.urlPattern) : true;
        const titleOk = req.windowTitle ? matchesPattern(t.title || "", req.windowTitle) : true;
        return urlOk && titleOk;
      });
      if (matched && Number.isInteger(matched.id)) {
        return matched;
      }
      return null;
    }
    return allTabs.find(
      (t) => !isInternalBrowserUrl(t.url || t.pendingUrl || "") && /^https?:\/\//i.test(t.url || t.pendingUrl || ""),
    ) || null;
  };

  let matched = findMatchingTab(await chrome.tabs.query({}));
  if (!matched && !firstOpenUrl && (req?.urlPattern || req?.windowTitle)) {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && !matched) {
      await sleep(60);
      matched = findMatchingTab(await chrome.tabs.query({}));
    }
  }

  if (matched && Number.isInteger(matched.id)) {
    await wakeTabIfNeeded(matched.id);
    await waitForTabHttpReady(matched.id, 3000);
    return { tabId: matched.id, createdUrl: null };
  }

  if (!firstOpenUrl) {
    throw new Error("no_ready_web_tab");
  }

  const allTabs = await chrome.tabs.query({});
  const reusable = allTabs.find(
    (t) => Number.isInteger(t.id) && !/^(chrome-extension|devtools):/i.test(String(t.url || "")),
  );
  if (reusable) {
    return {
      tabId: reusable.id,
      createdUrl: null,
    };
  }

  const created = await chrome.tabs.create({
    url: firstOpenUrl,
    active: false,
  });
  return {
    tabId: created.id,
    createdUrl: firstOpenUrl,
  };
}

function pageReadyCheck() {
  return document.readyState !== "loading" && Boolean(document.body);
}

function pageClickStep(step) {
  const norm = (v) => String(v || "").replace(/\s+/g, " ").trim().toLowerCase();
  const query = norm(step?.query ?? step?.text ?? step?.name ?? "");
  if (!query) {
    return { ok: false, reason: "missing_click_query" };
  }

  const INTERACTIVE_SELECTOR =
    'a, button, input[type="button"], input[type="submit"], input[type="file"], input[type="checkbox"], input[type="radio"], [role="button"], [role="tab"], [role="listitem"], [role="menuitem"], [role="combobox"], [role="option"], [role="radio"], [role="checkbox"], [role="link"], [aria-haspopup="listbox"], [data-identifier], [tabindex="0"], select, option, [onclick], .course-card, .subtab, .tab-btn, label';
  const TAB_SELECTOR = '[role="tab"], [aria-selected], .tab-btn, .subtab';
  const WRAPPER_SELECTOR = '[role="listitem"], .nav-entry, .course-card';
  const SPECIFIC_INTERACTIVE_SELECTOR =
    'a, button, input[type="button"], input[type="submit"], input[type="file"], input[type="checkbox"], input[type="radio"], [role="button"], [role="tab"], [role="menuitem"], [role="combobox"], [role="option"], [role="radio"], [role="checkbox"], [role="link"], [aria-haspopup="listbox"], [data-identifier], select, option, label';
  const SKIP_ANCESTORS = new Set(["HTML", "BODY", "MAIN", "HEADER", "NAV"]);
  const GROUP_STOP_TAGS = new Set(["HTML", "BODY", "MAIN", "HEADER", "NAV", "FORM", "DIALOG"]);
  const FIELD_CONTROL_SELECTOR =
    'input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"]), textarea, [contenteditable="true"], select, [role="combobox"], [aria-haspopup="listbox"]';

  const isFileInput = (el) =>
    Boolean(el && el.tagName === "INPUT" && String(el.type || "").toLowerCase() === "file");

  const pointsToFileInput = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (isFileInput(el)) return true;
    if (el.tagName === "LABEL") {
      if (isFileInput(el.control)) return true;
      if (el.htmlFor) {
        const forEl = document.getElementById(el.htmlFor);
        if (isFileInput(forEl)) return true;
      }
      if (el.querySelector?.('input[type="file"]')) return true;
    }
    if (
      el.matches?.('button, [role="button"], .upload-btn, .file-trigger, [role="listitem"], .nav-entry') &&
      el.querySelector?.('input[type="file"]')
    ) {
      return true;
    }
    return false;
  };

  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (cs) {
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      if (!isFileInput(el) && cs.opacity === "0") return false;
    }
    if (isFileInput(el)) return true;
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
    }
    return true;
  };

  const getMatchStrings = (el) => {
    const out = [];
    const push = (val) => {
      const n = norm(val);
      if (n) out.push(n);
    };
    push(el.getAttribute?.("aria-label"));
    push(el.innerText);
    push(el.textContent);
    push(el.getAttribute?.("title"));
    push(el.getAttribute?.("placeholder"));
    if (el.tagName === "INPUT" && (el.type === "button" || el.type === "submit")) {
      push(el.value);
    }
    push(el.id);
    push(el.getAttribute?.("data-identifier"));
    push(el.getAttribute?.("data-email"));
    const labelledBy = el.getAttribute?.("aria-labelledby");
    if (labelledBy && typeof document.getElementById === "function") {
      const refTexts = [];
      for (const refId of String(labelledBy).split(/\s+/).filter(Boolean)) {
        const refEl = document.getElementById(refId);
        if (refEl) {
          const t = refEl.innerText || refEl.textContent;
          push(t);
          if (norm(t)) refTexts.push(norm(t));
        }
      }
      if (refTexts.length > 1) push(refTexts.join(" "));
    }
    if (el.labels) {
      for (const lbl of el.labels) {
        push(lbl.innerText || lbl.textContent);
      }
    }
    if (el.id) {
      const escapedId =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(el.id)
          : el.id;
      for (const lbl of document.querySelectorAll?.(`label[for="${escapedId}"]`) || []) {
        push(lbl.innerText || lbl.textContent);
      }
    }
    const parentLabel = el.closest?.("label");
    if (parentLabel) {
      push(parentLabel.innerText || parentLabel.textContent);
    }
    if (el.matches?.(FIELD_CONTROL_SELECTOR)) {
      let anc = el.parentElement;
      for (let depth = 0; anc && depth < 4; depth += 1, anc = anc.parentElement) {
        if (GROUP_STOP_TAGS.has(anc.tagName) || anc.getAttribute?.("role") === "dialog") break;
        const rawCtrls = Array.from(anc.querySelectorAll?.(FIELD_CONTROL_SELECTOR) || []).filter(isVisible);
        const topCtrls = rawCtrls.filter(
          (c) => !rawCtrls.some((other) => other !== c && other.contains?.(c)),
        );
        if (topCtrls.length === 1 && (topCtrls[0] === el || topCtrls[0].contains?.(el))) {
          const blockTexts = [];
          const walk = (node) => {
            if (!node || node === el || el.contains?.(node)) return;
            if (node.getAttribute?.("role") === "listbox" || node.getAttribute?.("role") === "option") return;
            const kids = Array.from(node.children || []).filter((c) => !c.contains?.(el) && c !== el);
            if (kids.length === 0) {
              const t = norm(node.innerText || node.textContent);
              if (t && t !== "清除" && t !== "clear") {
                push(t);
                blockTexts.push(t);
              }
              return;
            }
            for (const kid of kids) walk(kid);
            const nodeT = norm(node.innerText || node.textContent);
            if (nodeT && !node.contains?.(el)) push(nodeT);
          };
          for (const ch of Array.from(anc.children || [])) walk(ch);
          if (blockTexts.length > 0) push(blockTexts.join(" "));
          break;
        }
        if (topCtrls.length > 1) break;
      }
    }
    const svg = el.querySelector?.("svg");
    if (svg) {
      push(svg.getAttribute?.("aria-label"));
      const svgTitle = svg.querySelector?.("title");
      if (svgTitle) push(svgTitle.textContent);
    }
    return out;
  };

  const classify = (el) => {
    const strs = getMatchStrings(el);
    let hasSubstr = false;
    for (const s of strs) {
      if (s === query) return "exact";
      if (s.includes(query)) hasSubstr = true;
    }
    return hasSubstr ? "substr" : null;
  };

  const exactList = [];
  const substrList = [];
  const seenExact = new Set();
  const seenSubstr = new Set();

  const recordCandidate = (el, tier) => {
    if (!el || !isVisible(el)) return;
    if (SKIP_ANCESTORS.has(el.tagName)) return;
    if (tier === "exact") {
      if (!seenExact.has(el)) {
        seenExact.add(el);
        exactList.push(el);
      }
    } else if (tier === "substr") {
      if (!seenSubstr.has(el)) {
        seenSubstr.add(el);
        substrList.push(el);
      }
    }
  };

  for (const el of document.querySelectorAll(INTERACTIVE_SELECTOR)) {
    const tier = classify(el);
    if (tier) recordCandidate(el, tier);
  }

  for (const leaf of document.querySelectorAll("span, div, p, svg, img, i, strong, b, em, h1, h2, h3, h4, li")) {
    if (SKIP_ANCESTORS.has(leaf.tagName)) continue;
    if (!isVisible(leaf)) continue;
    const leafTier = classify(leaf);
    if (!leafTier) continue;

    let cur = leaf.matches?.(INTERACTIVE_SELECTOR) ? leaf : leaf.parentElement;
    let interactiveAncestor = null;
    while (cur && !SKIP_ANCESTORS.has(cur.tagName)) {
      if (cur.matches?.(INTERACTIVE_SELECTOR)) {
        interactiveAncestor = cur;
        break;
      }
      cur = cur.parentElement;
    }

    if (interactiveAncestor) {
      const ancestorTier = classify(interactiveAncestor);
      const effectiveTier =
        leafTier === "exact" || ancestorTier === "exact" ? "exact" : "substr";
      recordCandidate(interactiveAncestor, effectiveTier);
    }
  }

  if (exactList.length === 0 && substrList.length === 0) {
    for (const el of document.querySelectorAll("li, div, span")) {
      if (SKIP_ANCESTORS.has(el.tagName) || !isVisible(el)) continue;
      const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (!cs || cs.cursor !== "pointer") continue;
      const tier = classify(el);
      if (tier) recordCandidate(el, tier);
    }
    const filterNested = (list) =>
      list.filter((outer) => !list.some((inner) => inner !== outer && outer.contains?.(inner)));
    const prunedExact = filterNested(exactList);
    exactList.length = 0;
    exactList.push(...prunedExact);
    const prunedSub = filterNested(substrList);
    substrList.length = 0;
    substrList.push(...prunedSub);
  }

  let cands = exactList.length > 0 ? exactList : substrList;

  if (cands.length > 1) {
    cands = cands.filter((outer) => {
      return !cands.some((inner) => {
        if (inner === outer || !outer.contains?.(inner)) return false;
        if (outer.matches?.(WRAPPER_SELECTOR)) return true;
        return inner.matches?.(SPECIFIC_INTERACTIVE_SELECTOR) && !outer.matches?.(SPECIFIC_INTERACTIVE_SELECTOR);
      });
    });
  }

  if (cands.length > 1) {
    const seenSplitLinks = new Map();
    const collapsed = [];
    for (const el of cands) {
      const wrapper = el.closest?.('[role="listitem"], .nav-entry');
      const href = el.tagName === "A" ? el.getAttribute?.("href") : null;
      if (wrapper && href) {
        const key = `${href}`;
        const existingIdx = seenSplitLinks.get(key);
        if (existingIdx !== undefined) {
          const prevEl = collapsed[existingIdx];
          if (prevEl.closest?.('[role="listitem"], .nav-entry') === wrapper) {
            const prevHasText = norm(prevEl.innerText || prevEl.textContent).length > 0;
            const curHasText = norm(el.innerText || el.textContent).length > 0;
            if (!prevHasText && curHasText) {
              collapsed[existingIdx] = el;
            }
            continue;
          }
        }
        seenSplitLinks.set(key, collapsed.length);
      }
      collapsed.push(el);
    }
    cands = collapsed;
  }

  if (step?.preferTab && cands.length > 1) {
    const tabCands = cands.filter((el) => el.matches?.(TAB_SELECTOR));
    if (tabCands.length > 0) cands = tabCands;
  }

  const ROLE_PREFER_SELECTORS = {
    Hyperlink: 'a, [role="link"]',
    Button: 'button, input[type="button"], input[type="submit"], [role="button"]',
    TabItem: '[role="tab"], [aria-selected], .tab-btn, .subtab',
    ListItem: '[role="listitem"], [role="option"], li, .course-card',
    MenuItem: '[role="menuitem"]',
    Combobox: '[role="combobox"], [aria-haspopup="listbox"], select',
    Option: '[role="option"], option, [role="menuitem"]',
  };
  if (step?.rolePrefer && cands.length > 1) {
    const roleSel = ROLE_PREFER_SELECTORS[step.rolePrefer];
    if (roleSel) {
      const roleCands = cands.filter(
        (el) => el.matches?.(roleSel) || Boolean(el.querySelector?.(roleSel)),
      );
      if (roleCands.length > 0) cands = roleCands;
    }
  }

  if (cands.length === 0) {
    return { ok: false, reason: "click_target_not_found", query: step?.query };
  }

  if (cands.length > 1 && !step?.allowMultiple) {
    return {
      ok: false,
      reason: "ambiguous_click_target",
      count: cands.length,
      candidates: cands.slice(0, 8).map((el) => ({
        tag: el.tagName || null,
        role: el.getAttribute?.("role") || null,
        text: norm(el.innerText || el.textContent || el.getAttribute?.("aria-label") || "").slice(0, 60),
        href: el.getAttribute?.("href") || null,
      })),
    };
  }

  const index = Number.isInteger(step?.nth) && step.nth >= 0 ? Math.min(step.nth, cands.length - 1) : 0;
  let target = cands[index];

  if (
    target.matches?.('[role="listitem"], .nav-entry') &&
    !target.getAttribute?.("href") &&
    !target.getAttribute?.("onclick")
  ) {
    const innerLinks = Array.from(
      target.querySelectorAll('a[href], button, [role="button"], [role="tab"]'),
    ).filter(isVisible);
    if (innerLinks.length > 0) {
      const matchingLink = innerLinks.find((lnk) => classify(lnk) !== null);
      target = matchingLink || innerLinks.find((lnk) => lnk.tagName === "A" && lnk.getAttribute("href")) || innerLinks[0];
    }
  }

  if (pointsToFileInput(target)) {
    return {
      ok: false,
      fallbackToUia: true,
      reason: "file_dialog_requires_uia",
    };
  }

  if (target.tagName === "OPTION") {
    const parentSelect = target.closest?.("select");
    if (parentSelect) {
      parentSelect.focus?.({ preventScroll: true });
      target.selected = true;
      if (target.value !== undefined) parentSelect.value = target.value;
      parentSelect.dispatchEvent(new Event("input", { bubbles: true }));
      parentSelect.dispatchEvent(new Event("change", { bubbles: true }));
      return {
        ok: true,
        tagName: target.tagName,
        text: norm(target.innerText || target.textContent || target.value || "").slice(0, 80),
      };
    }
  }

  target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  target.focus?.({ preventScroll: true });

  const rect =
    typeof target.getBoundingClientRect === "function"
      ? target.getBoundingClientRect()
      : { left: 0, top: 0, width: 10, height: 10 };
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const mouseInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: cx,
    clientY: cy,
    view: typeof window !== "undefined" ? window : undefined,
  };

  if (typeof PointerEvent === "function") {
    target.dispatchEvent(
      new PointerEvent("pointerdown", {
        ...mouseInit,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
      }),
    );
  }
  if (typeof MouseEvent === "function") {
    target.dispatchEvent(new MouseEvent("mousedown", mouseInit));
  }
  if (typeof PointerEvent === "function") {
    target.dispatchEvent(
      new PointerEvent("pointerup", {
        ...mouseInit,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
      }),
    );
  }
  if (typeof MouseEvent === "function") {
    target.dispatchEvent(new MouseEvent("mouseup", mouseInit));
  }
  target.click();

  return {
    ok: true,
    tagName: target.tagName,
    text: norm(target.innerText || target.textContent || "").slice(0, 80),
  };
}

function pageTypeStep(step) {
  const norm = (v) => String(v || "").replace(/\s+/g, " ").trim().toLowerCase();
  const query = norm(step?.query ?? step?.target ?? step?.field ?? step?.placeholder ?? "");
  const textVal = String(step?.text ?? "");

  const INPUT_SELECTOR =
    'input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"]), textarea, [contenteditable="true"]';

  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) {
      return false;
    }
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
    }
    return true;
  };

  const getFieldLabels = (el) => {
    const out = [];
    const push = (val) => {
      const n = norm(val);
      if (n) out.push(n);
    };
    push(el.getAttribute?.("placeholder"));
    push(el.getAttribute?.("aria-label"));
    push(el.getAttribute?.("name"));
    push(el.id);
    if (el.labels) {
      for (const lbl of el.labels) {
        push(lbl.innerText || lbl.textContent);
      }
    }
    if (el.id) {
      const escapedId =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(el.id)
          : el.id;
      for (const lbl of document.querySelectorAll(`label[for="${escapedId}"]`)) {
        push(lbl.innerText || lbl.textContent);
      }
    }
    const labelledBy = el.getAttribute?.("aria-labelledby");
    if (labelledBy && typeof document.getElementById === "function") {
      const refTexts = [];
      for (const refId of String(labelledBy).split(/\s+/).filter(Boolean)) {
        const refEl = document.getElementById(refId);
        if (refEl) {
          const t = refEl.innerText || refEl.textContent;
          push(t);
          if (norm(t)) refTexts.push(norm(t));
        }
      }
      if (refTexts.length > 1) push(refTexts.join(" "));
    }
    const parentLabel = el.closest?.("label");
    if (parentLabel) {
      push(parentLabel.innerText || parentLabel.textContent);
    }
    const GROUP_STOP_TAGS = new Set(["HTML", "BODY", "MAIN", "HEADER", "NAV", "FORM", "DIALOG"]);
    let anc = el.parentElement;
    for (let depth = 0; anc && depth < 4; depth += 1, anc = anc.parentElement) {
      if (GROUP_STOP_TAGS.has(anc.tagName) || anc.getAttribute?.("role") === "dialog") break;
      const ctrls = Array.from(anc.querySelectorAll?.(INPUT_SELECTOR) || []).filter(isVisible);
      if (ctrls.length === 1 && ctrls[0] === el) {
        for (const ch of Array.from(anc.children || [])) {
          if (ch === el || ch.contains?.(el)) continue;
          if (ch.getAttribute?.("role") === "listbox") continue;
          push(ch.innerText || ch.textContent);
        }
        break;
      }
      if (ctrls.length > 1) break;
    }
    return out;
  };

  const candidates = Array.from(document.querySelectorAll(INPUT_SELECTOR)).filter(isVisible);
  let target = null;

  if (!query) {
    if (candidates.length === 1 || step?.allowFirst) {
      target = candidates[0] || null;
    }
  } else {
    const exact = [];
    const substr = [];
    for (const el of candidates) {
      const labels = getFieldLabels(el);
      if (labels.some((l) => l === query)) {
        exact.push(el);
      } else if (labels.some((l) => l.includes(query))) {
        substr.push(el);
      }
    }
    const matched = exact.length > 0 ? exact : substr;
    if (matched.length > 1 && !step?.allowMultiple) {
      return { ok: false, reason: "ambiguous_type_target", count: matched.length };
    }
    target = matched[step?.nth || 0] || null;
  }

  if (!target) {
    return { ok: false, reason: "type_target_not_found", query: step?.query };
  }

  target.focus?.({ preventScroll: true });

  if (target.isContentEditable) {
    target.textContent = textVal;
  } else {
    const proto =
      target.tagName === "TEXTAREA"
        ? window.HTMLTextAreaElement?.prototype
        : window.HTMLInputElement?.prototype;
    const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(target, textVal);
    } else {
      target.value = textVal;
    }
  }

  if (typeof InputEvent === "function") {
    target.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        composed: true,
        data: textVal,
        inputType: "insertText",
      }),
    );
  } else {
    target.dispatchEvent(new Event("input", { bubbles: true }));
  }
  target.dispatchEvent(new Event("change", { bubbles: true }));

  if (step?.pressEnter === true) {
    const keyInit = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    let notCanceled = true;
    if (typeof KeyboardEvent === "function") {
      notCanceled = target.dispatchEvent(new KeyboardEvent("keydown", keyInit));
      target.dispatchEvent(new KeyboardEvent("keypress", keyInit));
      target.dispatchEvent(new KeyboardEvent("keyup", keyInit));
    } else {
      target.dispatchEvent({ type: "keydown", ...keyInit });
      target.dispatchEvent({ type: "keypress", ...keyInit });
      target.dispatchEvent({ type: "keyup", ...keyInit });
    }
    if (notCanceled && target.form) {
      if (typeof target.form.requestSubmit === "function") target.form.requestSubmit();
      else if (typeof target.form.submit === "function") target.form.submit();
    }
  }

  return { ok: true, tagName: target.tagName };
}

function pagePressKeyStep(step) {
  const rawKey = String(step?.key || "Enter");
  const isEnter = rawKey === "Enter" || rawKey.toLowerCase() === "return";
  const key = isEnter ? "Enter" : rawKey;
  const code = isEnter ? "Enter" : rawKey.length === 1 ? `Key${rawKey.toUpperCase()}` : rawKey;
  const keyCode = isEnter ? 13 : rawKey.length === 1 ? rawKey.toUpperCase().charCodeAt(0) : 0;
  const active = document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body;
  if (!active) return { ok: false, reason: "no_active_element" };
  const keyInit = {
    key,
    code,
    keyCode,
    which: keyCode,
    bubbles: true,
    cancelable: true,
    composed: true,
  };
  let notCanceled = true;
  if (typeof KeyboardEvent === "function") {
    notCanceled = active.dispatchEvent(new KeyboardEvent("keydown", keyInit));
    active.dispatchEvent(new KeyboardEvent("keypress", keyInit));
    active.dispatchEvent(new KeyboardEvent("keyup", keyInit));
  } else {
    active.dispatchEvent({ type: "keydown", ...keyInit });
    active.dispatchEvent({ type: "keypress", ...keyInit });
    active.dispatchEvent({ type: "keyup", ...keyInit });
  }
  if (isEnter && notCanceled && active.form) {
    if (typeof active.form.requestSubmit === "function") active.form.requestSubmit();
    else if (typeof active.form.submit === "function") active.form.submit();
  }
  return { ok: true, key };
}

function pageCheckTextStep(patternSource) {
  const text = String(document.body?.innerText || "");
  try {
    return new RegExp(patternSource, "i").test(text);
  } catch {
    return text.toLowerCase().includes(String(patternSource || "").toLowerCase());
  }
}

function pageReadTextStep(maxChars) {
  const raw = String(document.body?.innerText || "");
  const cleaned = raw
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned.slice(0, maxChars);
}

function pageReadFieldsStep() {
  const norm = (v) => String(v || "").replace(/\s+/g, " ").trim();
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) {
      return false;
    }
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
    }
    return true;
  };
  const SEL =
    'input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"]), textarea, select, [role="combobox"], [aria-haspopup="listbox"]';
  const raw = Array.from(document.querySelectorAll(SEL)).filter(isVisible);
  const topFields = raw.filter(
    (el) => !raw.some((outer) => outer !== el && outer.contains?.(el) && (outer.getAttribute?.("role") === "combobox" || outer.getAttribute?.("aria-haspopup") === "listbox")),
  );
  const STOP = new Set(["HTML", "BODY", "MAIN", "HEADER", "NAV", "FORM", "DIALOG"]);
  const getLabel = (el) => {
    const aria = norm(el.getAttribute?.("aria-label"));
    if (aria) return aria;
    if (el.labels && el.labels.length > 0) {
      const t = norm(el.labels[0].innerText || el.labels[0].textContent);
      if (t) return t;
    }
    const lb = el.getAttribute?.("aria-labelledby");
    if (lb && typeof document.getElementById === "function") {
      const t = lb
        .split(/\s+/)
        .map((id) => norm(document.getElementById(id)?.innerText || document.getElementById(id)?.textContent))
        .filter(Boolean)
        .join(" ");
      if (t) return t;
    }
    let anc = el.parentElement;
    for (let depth = 0; anc && depth < 4; depth += 1, anc = anc.parentElement) {
      if (STOP.has(anc.tagName) || anc.getAttribute?.("role") === "dialog") break;
      const groupRaw = Array.from(anc.querySelectorAll?.(SEL) || []).filter(isVisible);
      const groupTop = groupRaw.filter((c) => !groupRaw.some((o) => o !== c && o.contains?.(c)));
      if (groupTop.length === 1 && (groupTop[0] === el || groupTop[0].contains?.(el))) {
        const parts = [];
        for (const ch of Array.from(anc.children || [])) {
          if (ch === el || ch.contains?.(el) || ch.getAttribute?.("role") === "listbox") continue;
          const t = norm(ch.innerText || ch.textContent);
          if (t && t !== "清除" && t !== "clear") parts.push(t);
        }
        if (parts.length > 0) return parts.join(" ");
      }
      if (groupTop.length > 1) break;
    }
    return norm(el.getAttribute?.("placeholder") || el.getAttribute?.("name") || el.id || "");
  };

  return topFields.map((el) => {
    const role = el.getAttribute?.("role") || el.tagName.toLowerCase();
    let val = "";
    if (el.tagName === "SELECT") {
      const selOpt = el.options?.[el.selectedIndex];
      val = norm(selOpt?.text || selOpt?.value || el.value || "");
    } else if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
      val = el.checked ? "checked" : "unchecked";
    } else if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      val = norm(el.value);
    } else {
      const innerInput = el.querySelector?.("input, textarea");
      val = norm(
        (innerInput && innerInput.value) ||
          el.getAttribute?.("aria-valuetext") ||
          el.value ||
          el.innerText ||
          el.textContent,
      );
    }
    return {
      role,
      label: getLabel(el),
      value: val,
      placeholder: el.getAttribute?.("placeholder") || null,
      id: el.id || null,
      name: el.getAttribute?.("name") || null,
      disabled: Boolean(el.disabled),
    };
  });
}

export async function executePipeline(req = {}) {
  const pipelineStart = Date.now();
  const steps = Array.isArray(req?.steps) ? req.steps : [];
  const stepLogs = [];
  const reads = {};
  let completedSteps = 0;

  let resolved;
  try {
    resolved = await resolveTargetTabId(req);
  } catch (err) {
    return {
      ok: false,
      fallbackToUia: true,
      reason: err?.message || "tab_resolution_failed",
      completedSteps: 0,
      steps: stepLogs,
      reads,
      totalMs: Date.now() - pipelineStart,
    };
  }

  let tabId = resolved.tabId;
  let createdUrlForStep0 = resolved.createdUrl;
  const ephemeralTabIds = new Set();
  if (createdUrlForStep0 && Number.isInteger(tabId)) {
    ephemeralTabIds.add(tabId);
  }
  const hasCloseTabStep = steps.some((st) => st && st.action === "close_tab" && !st.urlPattern);

  if (req?.activateTab === true && Number.isInteger(tabId)) {
    try {
      const updated = await chrome.tabs.update(tabId, { active: true });
      if (updated?.windowId !== undefined) {
        await chrome.windows.update(updated.windowId, { focused: true });
      }
    } catch {}
  }

  for (let idx = 0; idx < steps.length; idx++) {
    completedSteps = idx;
    const s = steps[idx] || {};
    const action = s.action;
    const startedAt = Date.now();

    const failStep = async (reason, extra = {}) => {
      const ms = Date.now() - startedAt;
      stepLogs.push({ idx, action, ms, ok: false, reason });
      if (hasCloseTabStep && ephemeralTabIds.size > 0) {
        try {
          await chrome.tabs.remove(Array.from(ephemeralTabIds));
        } catch {}
      }
      return {
        ok: false,
        ...(extra.fallbackToUia ? { fallbackToUia: true } : {}),
        ...(extra.candidates ? { candidates: extra.candidates } : {}),
        reason,
        completedSteps,
        steps: stepLogs,
        reads,
        totalMs: Date.now() - pipelineStart,
      };
    };

    try {
      if (action === "open_url") {
        const url = String(s.url || "");
        if (isRestrictedUrlScheme(url)) {
          return await failStep("restricted_url_scheme", { fallbackToUia: true });
        }
        const isNewTabNav = Boolean(s.newTab === true || (idx === 0 && createdUrlForStep0 === url));
        let beforeUrl = "";
        if (!isNewTabNav && Number.isInteger(tabId)) {
          try {
            beforeUrl = (await chrome.tabs.get(tabId))?.url || "";
          } catch {}
        }
        if (s.newTab === true && !(idx === 0 && createdUrlForStep0 === url)) {
          const newBgTab = await chrome.tabs.create({ url, active: false });
          tabId = newBgTab.id;
          if (Number.isInteger(tabId)) {
            ephemeralTabIds.add(tabId);
          }
        } else if (!(idx === 0 && createdUrlForStep0 === url)) {
          await chrome.tabs.update(tabId, { url });
        }
        createdUrlForStep0 = null;

        const timeoutMs = Number.isInteger(s.timeoutMs) && s.timeoutMs > 0 ? s.timeoutMs : 8000;
        const deadline = Date.now() + timeoutMs;
        let ready = false;
        while (Date.now() <= deadline) {
          try {
            const tabInfo = await chrome.tabs.get(tabId);
            const curUrl = tabInfo?.url || "";
            const navElapsed = Date.now() - startedAt;
            const allowInteractiveProbe =
              navElapsed >= 450 && (isNewTabNav || curUrl !== beforeUrl || navElapsed >= 1200);
            if (
              /^https?:\/\//i.test(curUrl) &&
              !isInternalBrowserUrl(curUrl) &&
              (tabInfo?.status === "complete" || allowInteractiveProbe)
            ) {
              const docReady = await runInTab(tabId, pageReadyCheck);
              if (docReady === true) {
                ready = true;
                break;
              }
            }
          } catch {}
          await sleep(40);
        }
        if (!ready) {
          return await failStep("open_url_timeout");
        }
      } else if (action === "switch_tab") {
        const q = String(s.query || "").trim().toLowerCase();
        const allTabs = await chrome.tabs.query({});
        const matchedTab = allTabs.find((t) => {
          if (isInternalBrowserUrl(t.url)) return false;
          return (
            String(t.title || "").toLowerCase().includes(q) ||
            String(t.url || "").toLowerCase().includes(q)
          );
        });

        if (matchedTab && Number.isInteger(matchedTab.id)) {
          if (matchedTab.id !== tabId) {
            tabId = matchedTab.id;
          }
        } else {
          const clickRes = await runInTab(tabId, pageClickStep, [{ ...s, preferTab: true }]);
          if (!clickRes?.ok) {
            return await failStep(clickRes?.reason || "switch_tab_failed", {
              fallbackToUia: Boolean(clickRes?.fallbackToUia),
            });
          }
          await sleep(40);
        }
      } else if (action === "click") {
        if (s.requiresNativeUia === true) {
          return await failStep("file_dialog_requires_uia", { fallbackToUia: true });
        }
        const clickRes = await runInTab(tabId, pageClickStep, [s]);
        if (!clickRes?.ok) {
          return await failStep(clickRes?.reason || "click_failed", {
            fallbackToUia: Boolean(clickRes?.fallbackToUia),
            ...(clickRes?.candidates ? { candidates: clickRes.candidates } : {}),
          });
        }
        await sleep(40);
      } else if (action === "type") {
        const typeRes = await runInTab(tabId, pageTypeStep, [s]);
        if (!typeRes?.ok) {
          return await failStep(typeRes?.reason || "type_failed");
        }
        if (s.pressEnter === true) await sleep(60);
      } else if (action === "press_key") {
        const keyRes = await runInTab(tabId, pagePressKeyStep, [s]);
        if (!keyRes?.ok) {
          return await failStep(keyRes?.reason || "press_key_failed");
        }
        await sleep(60);
      } else if (action === "wait_text") {
        const patternSource = String(s.pattern ?? s.query ?? "");
        const timeoutMs = Number.isInteger(s.timeoutMs) && s.timeoutMs > 0 ? s.timeoutMs : 4000;
        const deadline = Date.now() + timeoutMs;
        let pollIdx = 0;
        let matched = false;
        while (Date.now() <= deadline) {
          try {
            const ok = await runInTab(tabId, pageCheckTextStep, [patternSource]);
            if (ok === true) {
              matched = true;
              break;
            }
          } catch {}
          const delay =
            WAIT_TEXT_BACKOFF_MS[Math.min(pollIdx, WAIT_TEXT_BACKOFF_MS.length - 1)];
          pollIdx += 1;
          await sleep(delay);
        }
        if (!matched) {
          return await failStep("wait_text_timeout");
        }
      } else if (action === "read_text") {
        const maxChars = Number.isInteger(s.maxChars) && s.maxChars > 0 ? s.maxChars : 1400;
        const text = await runInTab(tabId, pageReadTextStep, [maxChars]);
        const key = s.key || `read_${idx}`;
        reads[key] = typeof text === "string" ? text : "";
      } else if (action === "read_fields") {
        const fields = await runInTab(tabId, pageReadFieldsStep, []);
        const key = s.key || `fields_${idx}`;
        reads[key] = Array.isArray(fields) ? fields : [];
      } else if (action === "sleep") {
        const ms = Number.isInteger(s.ms) && s.ms >= 0 ? s.ms : 150;
        await sleep(ms);
      } else if (action === "close_tab") {
        if (s.urlPattern) {
          const allTabs = await chrome.tabs.query({});
          const targetIds = allTabs
            .filter((t) => matchesPattern(t.url || t.pendingUrl || "", s.urlPattern))
            .map((t) => t.id)
            .filter(Number.isInteger);
          if (targetIds.length > 0) {
            await chrome.tabs.remove(targetIds);
            for (const tid of targetIds) ephemeralTabIds.delete(tid);
          }
        } else if (Number.isInteger(tabId)) {
          try {
            await chrome.tabs.remove(tabId);
            ephemeralTabIds.delete(tabId);
          } catch {}
        }
      } else if (action === "native_uia") {
        return await failStep("explicit_native_uia_step", { fallbackToUia: true });
      } else {
        return await failStep(`unknown_step_action:${String(action)}`);
      }

      stepLogs.push({ idx, action, ms: Date.now() - startedAt, ok: true });
      completedSteps = idx + 1;
    } catch (err) {
      return await failStep(err?.message || "step_execution_error");
    }
  }

  let finalTab = null;
  try {
    finalTab = await chrome.tabs.get(tabId);
  } catch {}

  return {
    ok: true,
    tabId,
    windowId: finalTab?.windowId,
    title: finalTab?.title || "",
    url: finalTab?.url || "",
    completedSteps,
    steps: stepLogs,
    reads,
    totalMs: Date.now() - pipelineStart,
  };
}

export async function handleBridgeMessage(msg, sendFn) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "pong") return;

  if (msg.type === "list_tabs" && typeof msg.id === "string") {
    try {
      const rawTabs = await chrome.tabs.query({});
      const tabs = rawTabs.map((t) => ({
        id: t.id,
        windowId: t.windowId,
        index: t.index,
        title: t.title || "",
        url: t.url || "",
        active: Boolean(t.active),
        pinned: Boolean(t.pinned),
        discarded: Boolean(t.discarded),
        status: t.status || "",
      }));
      sendFn({ id: msg.id, type: "result", payload: { ok: true, tabs } });
    } catch (err) {
      sendFn({
        id: msg.id,
        type: "result",
        payload: { ok: false, reason: err?.message || "list_tabs_failed", tabs: [] },
      });
    }
    return;
  }

  if (msg.type === "reload_extension" && typeof msg.id === "string") {
    sendFn({ id: msg.id, type: "result", payload: { ok: true, reloading: true } });
    setTimeout(() => {
      try {
        chrome.runtime?.reload?.();
      } catch {}
    }, 40);
    return;
  }

  if (msg.type === "exec_pipeline" && typeof msg.id === "string") {
    const payload = await executePipeline(msg.payload || {});
    sendFn({ id: msg.id, type: "result", payload });
  }
}

async function connectBridge(forceReconnect = false) {
  if (isConnecting) return;
  if (
    !forceReconnect &&
    activeSocket &&
    (activeSocket.readyState === WebSocket.OPEN || activeSocket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  if (forceReconnect && activeSocket) {
    try {
      activeSocket.close();
    } catch {}
    activeSocket = null;
  }

  isConnecting = true;
  try {
    const cfg = await loadBridgeConfig();
    const wsUrl = `ws://${cfg.host}:${cfg.port}/ws?token=${encodeURIComponent(cfg.token)}`;
    const ws = new WebSocket(wsUrl);
    activeSocket = ws;

    ws.onopen = () => {
      reconnectAttempt = 0;
      clearTimers();
      sendSocketJson(ws, {
        type: "hello",
        extensionId: chrome.runtime?.id || "unknown",
        userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
        version: chrome.runtime?.getManifest?.().version || "1.0.0",
      });
      pingTimer = setInterval(() => {
        sendSocketJson(ws, { type: "ping", ts: Date.now() });
      }, PING_INTERVAL_MS);
    };

    ws.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data || ""));
      } catch {
        return;
      }
      await handleBridgeMessage(msg, (reply) => sendSocketJson(ws, reply));
    };

    ws.onclose = () => {
      if (activeSocket === ws) {
        activeSocket = null;
      }
      clearTimers();
      scheduleReconnect();
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch {}
    };
  } catch {
    clearTimers();
    scheduleReconnect();
  } finally {
    isConnecting = false;
  }
}

if (typeof chrome !== "undefined" && chrome.runtime && chrome.alarms) {
  chrome.runtime.onInstalled.addListener(() => {
    ensureKeepAliveAlarm();
    connectBridge(true);
  });
  chrome.runtime.onStartup.addListener(() => {
    ensureKeepAliveAlarm();
    connectBridge(true);
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name === ALARM_NAME) {
      connectBridge(false);
    }
  });
  chrome.tabs?.onActivated?.addListener(() => connectBridge(false));
  chrome.tabs?.onCreated?.addListener(() => connectBridge(false));
  chrome.tabs?.onUpdated?.addListener((_tabId, info) => {
    if (info?.status === "complete") connectBridge(false);
  });

  ensureKeepAliveAlarm();
  connectBridge(false);
}
