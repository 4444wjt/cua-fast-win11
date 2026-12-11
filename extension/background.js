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
let bridgeConfigPromise = null;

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
  if (raw.includes("*") && !/[()[\]{}^$\\+|]|\.\*/.test(raw)) {
    const globRe = raw
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    try {
      if (new RegExp(globRe, "i").test(value)) return true;
    } catch {}
  }
  try {
    return new RegExp(raw, "i").test(value);
  } catch {
    return false;
  }
}

export async function loadBridgeConfig() {
  if (globalThis.__cuaBridgeConfigOverride) {
    return globalThis.__cuaBridgeConfigOverride;
  }
  if (!bridgeConfigPromise) {
    const read = async () => {
      const res = await fetch(chrome.runtime.getURL("bridge-config.json"), { cache: "no-store" });
      if (!res.ok) throw new Error(`Failed to fetch bridge-config.json: ${res.status}`);
      const cfg = await res.json();
      if (!cfg?.host || !cfg.port || !cfg.token) throw new Error("Invalid bridge-config.json payload");
      return cfg;
    };
    const pending = withTimeout(read(), 5000, "bridge_config_timeout").catch((err) => {
      if (bridgeConfigPromise === pending) bridgeConfigPromise = null;
      throw err;
    });
    bridgeConfigPromise = pending;
  }
  return bridgeConfigPromise;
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
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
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

async function executeScriptWithRetry(target, func, args = [], timeoutMs = 2500) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const results = await withTimeout(
        (async () => {
          const rawResults = await chrome.scripting.executeScript({
            target,
            func,
            args,
          });
          const list = Array.isArray(rawResults) ? rawResults : [];
          if (list.some((r) => r && typeof r.result?.then === "function")) {
            return await Promise.all(
              list.map(async (r) =>
                r && typeof r.result?.then === "function" ? { ...r, result: await r.result } : r,
              ),
            );
          }
          return list;
        })(),
        timeoutMs,
        "execute_script_timeout",
      );
      return results;
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err || "");
      if (
        attempt < 2 &&
        (func === pageReadyCheck || func === pageReadTextStep || func === pageReadFieldsStep) &&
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

async function runInTab(tabId, func, args = [], timeoutMs = 2500, frameId = undefined) {
  const target = Number.isInteger(frameId) ? { tabId, frameIds: [frameId] } : { tabId };
  const results = await executeScriptWithRetry(target, func, args, timeoutMs);
  return results?.[0]?.result;
}

async function runInAllFrames(tabId, func, args = [], timeoutMs = 3500) {
  return await executeScriptWithRetry({ tabId, allFrames: true }, func, args, timeoutMs);
}

async function runStepWithFrameFallback(tabId, pageStepFn, step, notFoundReason) {
  const explicitFrameId = Number.isInteger(step?.frameId) ? step.frameId : undefined;
  let res = await runInTab(tabId, pageStepFn, [step], 2500, explicitFrameId);
  if (!res?.ok && step?.allFrames === true && explicitFrameId === undefined && res?.reason === notFoundReason) {
    const frames = await runInAllFrames(tabId, () => true, [], 2000);
    for (const fr of frames) {
      if (!Number.isInteger(fr?.frameId) || fr.frameId === 0) continue;
      const childRes = await runInTab(tabId, pageStepFn, [step], 2500, fr.frameId);
      if (childRes?.reason !== notFoundReason) return childRes;
    }
  }
  return res;
}

async function reloadAndWait(tabId, timeoutMs = 6000) {
  await withTimeout(chrome.tabs.reload(tabId), 3000, "tabs_reload_timeout");
  const reloadStartedAt = Date.now();
  await sleep(250);
  const deadline = reloadStartedAt + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      const info = await withTimeout(chrome.tabs.get(tabId), 1500, "tabs_get_timeout");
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
  throw new Error("tab_wake_timeout");
}

async function wakeTabIfNeeded(tabId, info) {
  if (info?.discarded === true) return reloadAndWait(tabId);
  if (info?.status === "loading" || info?.pendingUrl) return waitForTabHttpReady(tabId);
  return info;
}

async function waitForTabHttpReady(tabId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      const info = await withTimeout(chrome.tabs.get(tabId), 1500, "tabs_get_timeout");
      const url = info?.url || "";
      if (/^https?:\/\//i.test(url) && info.status !== "loading" && !info.pendingUrl) {
        return info;
      }
    } catch {}
    await sleep(40);
  }
  return withTimeout(chrome.tabs.get(tabId), 1500, "tabs_get_timeout");
}

async function ensureTabSettledIfLoading(tabId, timeoutMs = 6000) {
  if (!Number.isInteger(tabId)) return;
  const tabInfo = await chrome.tabs.get(tabId).catch(() => null);
  if (tabInfo?.status === "loading" || Boolean(tabInfo?.pendingUrl)) {
    await waitForTabHttpReady(tabId, timeoutMs).catch(() => null);
  }
}

async function resolveTargetTabId(req) {
  if (Number.isInteger(req?.tabId)) {
    let existing = null;
    try {
      existing = await withTimeout(chrome.tabs.get(req.tabId), 2000, "tabs_get_timeout");
    } catch (err) {
      if (err?.message === "tabs_get_timeout") throw err;
      throw new Error(`tab_not_found:${req.tabId}`);
    }
    if (existing && Number.isInteger(existing.id)) {
      return { tabId: existing.id, tabInfo: await wakeTabIfNeeded(existing.id, existing), createdUrl: null };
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
      const matches = allTabs.filter((t) => {
        const candidateUrl = t.url && !isInternalBrowserUrl(t.url) ? t.url : t.pendingUrl || "";
        if (!candidateUrl || isInternalBrowserUrl(candidateUrl)) return false;
        const urlOk = req.urlPattern ? matchesPattern(candidateUrl, req.urlPattern) : true;
        const titleOk = req.windowTitle ? matchesPattern(t.title || "", req.windowTitle) : true;
        return Number.isInteger(t.id) && urlOk && titleOk;
      });
      return matches.find((t) => t.active && !t.discarded) || matches.find((t) => !t.discarded) || matches[0];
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
    return { tabId: matched.id, tabInfo: await wakeTabIfNeeded(matched.id, matched), createdUrl: null };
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

function pageReadyCheck(previousUrl) {
  return document.readyState !== "loading" && Boolean(document.body) &&
    (!previousUrl || globalThis.location?.href !== previousUrl);
}

export function pageClickStep(step) {
  const norm = (v) => String(v || "").replace(/\s+/g, " ").trim().toLowerCase();
  const query = norm(step?.query ?? step?.text ?? step?.name ?? "");
  if (!query) {
    return { ok: false, reason: "missing_click_query" };
  }

  const SKIP_ANCESTORS = new Set(["HTML", "BODY", "MAIN", "HEADER", "NAV"]);
  const GROUP_STOP_TAGS = new Set(["HTML", "BODY", "MAIN", "HEADER", "NAV", "FORM", "DIALOG"]);
  const ROLE_PREFER_SELECTORS = {
    Hyperlink: 'a, [role="link"]',
    Button: 'button, input[type="button"], input[type="submit"], [role="button"]',
    TabItem: '[role="tab"], [aria-selected], .tab-btn, .subtab',
    ListItem: '[role="listitem"], [role="option"], li, .course-card',
    MenuItem: '[role="menuitem"]',
    Combobox: '[role="combobox"], [aria-haspopup="listbox"], select',
    Option: '[role="option"], option, [role="menuitem"]',
  };

  const isFileInput = (el) =>
    Boolean(el && el.tagName === "INPUT" && String(el.type || "").toLowerCase() === "file");

  const isInputCtrl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const t = String(el.type || "").toLowerCase();
    if (el.tagName === "INPUT") return t !== "hidden" && t !== "file" && t !== "button" && t !== "submit";
    return el.tagName === "TEXTAREA" || el.getAttribute?.("contenteditable") === "true";
  };

  const isFieldCtrl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (isInputCtrl(el) || el.tagName === "SELECT") return true;
    const r = el.getAttribute?.("role");
    return r === "combobox" || el.getAttribute?.("aria-haspopup") === "listbox";
  };

  const isSpecificInteractive = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === "A" || tag === "BUTTON" || tag === "SELECT" || tag === "OPTION" || tag === "LABEL") return true;
    if (tag === "INPUT") {
      const t = String(el.type || "").toLowerCase();
      return t === "button" || t === "submit" || t === "file" || t === "checkbox" || t === "radio";
    }
    const r = el.getAttribute?.("role");
    if (
      r === "button" ||
      r === "tab" ||
      r === "menuitem" ||
      r === "combobox" ||
      r === "option" ||
      r === "radio" ||
      r === "switch" ||
      r === "checkbox" ||
      r === "link"
    ) {
      return true;
    }
    if (el.getAttribute?.("aria-haspopup") === "listbox") return true;
    return Boolean(el.getAttribute?.("data-identifier"));
  };

  const isInteractive = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (isSpecificInteractive(el)) return true;
    if (el.getAttribute?.("role") === "listitem") return true;
    if (el.getAttribute?.("tabindex") === "0") return true;
    if (el.getAttribute?.("onclick")) return true;
    return Boolean(el.matches?.(".course-card, .subtab, .tab-btn"));
  };

  const isLeafProbe = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const t = el.tagName;
    return (
      t === "SPAN" ||
      t === "DIV" ||
      t === "P" ||
      t === "SVG" ||
      t === "IMG" ||
      t === "I" ||
      t === "STRONG" ||
      t === "B" ||
      t === "EM" ||
      t === "H1" ||
      t === "H2" ||
      t === "H3" ||
      t === "H4" ||
      t === "LI"
    );
  };

  const isTabEl = (el) =>
    Boolean(
      el &&
        (el.getAttribute?.("role") === "tab" ||
          el.getAttribute?.("aria-selected") ||
          el.matches?.(".tab-btn, .subtab")),
    );

  const isWrapperEl = (el) =>
    Boolean(el && (el.getAttribute?.("role") === "listitem" || el.matches?.(".nav-entry, .course-card")));

  const visMemo = new WeakMap();
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (visMemo.has(el)) return visMemo.get(el);
    let res = true;
    const cs = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (cs && (cs.display === "none" || cs.visibility === "hidden" || (!isFileInput(el) && cs.opacity === "0"))) {
      res = false;
    } else if (isFileInput(el)) {
      res = true;
    } else if (el.tagName === "OPTION") {
      const parentSel = el.closest?.("select");
      res = Boolean(parentSel && !el.disabled && !parentSel.disabled && isVisible(parentSel));
    } else if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) res = false;
    }
    visMemo.set(el, res);
    return res;
  };

  // O(N + L) single-pass flat CSR index across Document + open ShadowRoots (zero per-node arrays)
  const roots = [document];
  const nodes = [];
  const nodeToId = new Map();
  const nodeRoot = [];
  const byIdByRoot = new Map();
  const addNode = (el, root) => {
    if (!el || el.nodeType !== 1 || nodeToId.has(el)) return -1;
    const id = nodes.length;
    nodes.push(el);
    nodeToId.set(el, id);
    nodeRoot.push(root);
    if (el.id) {
      let idMap = byIdByRoot.get(root);
      if (!idMap) {
        idMap = new Map();
        byIdByRoot.set(root, idMap);
      }
      if (!idMap.has(el.id)) idMap.set(el.id, id);
    }
    return id;
  };
  for (let ri = 0; ri < roots.length; ri++) {
    const root = roots[ri];
    const list = root.querySelectorAll ? root.querySelectorAll("*") : [];
    const rootStart = nodes.length;
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (el.shadowRoot && !roots.includes(el.shadowRoot)) roots.push(el.shadowRoot);
      addNode(el, root);
    }
    for (let k = rootStart; k < nodes.length; k++) {
      const chs = nodes[k].children;
      if (chs && chs.length) {
        for (let ci = 0; ci < chs.length; ci++) {
          const ch = chs[ci];
          if (ch && ch.shadowRoot && !roots.includes(ch.shadowRoot)) roots.push(ch.shadowRoot);
          addNode(ch, root);
        }
      }
    }
  }

  const N = nodes.length;
  const EMPTY = -1;
  const MANY = -2;
  const parentIdx = new Int32Array(N).fill(EMPTY);
  const firstChild = new Int32Array(N).fill(EMPTY);
  const lastChild = new Int32Array(N).fill(EMPTY);
  const nextSibling = new Int32Array(N).fill(EMPTY);
  const topIds = [];
  for (let i = 0; i < N; i++) {
    const el = nodes[i];
    let pId = EMPTY;
    if (el.parentElement && nodeToId.has(el.parentElement)) {
      pId = nodeToId.get(el.parentElement);
    } else {
      const r = nodeRoot[i];
      if (r !== document && r.host && nodeToId.has(r.host)) {
        pId = nodeToId.get(r.host);
      }
    }
    parentIdx[i] = pId;
    if (pId >= 0) {
      if (firstChild[pId] === EMPTY) firstChild[pId] = i;
      else nextSibling[lastChild[pId]] = i;
      lastChild[pId] = i;
    } else {
      topIds.push(i);
    }
  }

  const postorder = new Int32Array(N);
  let postLen = 0;
  const ownerCombo = new Int32Array(N).fill(EMPTY);
  const closestLabel = new Int32Array(N).fill(EMPTY);
  const inListbox = new Uint8Array(N);
  const visited = new Uint8Array(N);
  const dfsStack = [];
  for (let ti = topIds.length - 1; ti >= 0; ti--) dfsStack.push(topIds[ti]);
  while (dfsStack.length > 0) {
    const item = dfsStack.pop();
    if (item < 0) {
      postorder[postLen++] = ~item;
      continue;
    }
    if (visited[item]) continue;
    visited[item] = 1;
    const pId = parentIdx[item];
    if (pId >= 0) {
      const pEl = nodes[pId];
      const pRole = pEl.getAttribute?.("role");
      const pHasList = pEl.getAttribute?.("aria-haspopup");
      if (ownerCombo[pId] !== EMPTY) {
        ownerCombo[item] = ownerCombo[pId];
      } else if ((pRole === "combobox" || pHasList === "listbox") && isVisible(pEl)) {
        ownerCombo[item] = pId;
      } else {
        ownerCombo[item] = EMPTY;
      }
      closestLabel[item] = pEl.tagName === "LABEL" ? pId : closestLabel[pId];
      inListbox[item] = inListbox[pId] || pRole === "listbox" || pRole === "option" ? 1 : 0;
    }
    dfsStack.push(~item);
    for (let ch = firstChild[item]; ch !== EMPTY; ch = nextSibling[ch]) dfsStack.push(ch);
  }

  const joinSole = (a, b) => (a === EMPTY ? b : b === EMPTY ? a : a === b ? a : MANY);
  const subField = new Int32Array(N).fill(EMPTY);
  const subFile = new Int32Array(N).fill(EMPTY);
  const svgDirect = new Int32Array(N).fill(EMPTY);
  for (let pi = 0; pi < postLen; pi++) {
    const i = postorder[pi];
    const el = nodes[i];
    const selfField = isFieldCtrl(el) && isVisible(el) ? (ownerCombo[i] !== EMPTY ? ownerCombo[i] : i) : EMPTY;
    let fAcc = selfField;
    let fiAcc = isFileInput(el) ? i : EMPTY;
    let sDirect = (el.localName === "svg" || el.tagName === "SVG") ? i : EMPTY;
    for (let ch = firstChild[i]; ch !== EMPTY; ch = nextSibling[ch]) {
      fAcc = joinSole(fAcc, subField[ch]);
      fiAcc = joinSole(fiAcc, subFile[ch]);
      if (sDirect === EMPTY) {
        sDirect = (nodes[ch].localName === "svg" || nodes[ch].tagName === "SVG") ? ch : svgDirect[ch];
      }
    }
    subField[i] = fAcc;
    subFile[i] = fiAcc;
    svgDirect[i] = sDirect;
  }

  // O(L) label index per root
  const labelsByForRoot = new Map();
  for (let ri = 0; ri < roots.length; ri++) {
    const root = roots[ri];
    const fMap = new Map();
    const lbls = root.querySelectorAll ? root.querySelectorAll("label") : [];
    for (let i = 0; i < lbls.length; i++) {
      const lIdx = nodeToId.get(lbls[i]);
      if (lIdx === undefined) continue;
      const f = lbls[i].htmlFor || lbls[i].getAttribute?.("for") || "";
      if (f) {
        let arr = fMap.get(f);
        if (!arr) {
          arr = [];
          fMap.set(f, arr);
        }
        arr.push(lIdx);
      }
    }
    labelsByForRoot.set(root, fMap);
  }

  const getByIdInSameRoot = (idx, refId) => {
    if (!refId) return null;
    const idMap = byIdByRoot.get(nodeRoot[idx]);
    if (idMap && idMap.has(refId)) return nodes[idMap.get(refId)];
    return (nodes[idx].getRootNode?.() || document).getElementById?.(refId) || null;
  };

  const pointsToFileInput = (idx) => {
    if (idx === undefined || idx < 0 || idx >= N) return false;
    const el = nodes[idx];
    if (isFileInput(el)) return true;
    if (el.tagName === "LABEL") {
      if (isFileInput(el.control)) return true;
      const f = el.htmlFor || el.getAttribute?.("for");
      if (f && isFileInput(getByIdInSameRoot(idx, f))) return true;
      if (subFile[idx] !== EMPTY) return true;
    }
    if (
      subFile[idx] !== EMPTY &&
      el.matches?.('button, [role="button"], .upload-btn, .file-trigger, [role="listitem"], .nav-entry')
    ) {
      return true;
    }
    return false;
  };

  const matchCache = new Map();
  const getMatchStrings = (idx) => {
    if (matchCache.has(idx)) return matchCache.get(idx);
    const el = nodes[idx];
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
    if (labelledBy) {
      const refTexts = [];
      for (const refId of String(labelledBy).split(/\s+/).filter(Boolean)) {
        const refEl = getByIdInSameRoot(idx, refId);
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
      const arr = labelsByForRoot.get(nodeRoot[idx])?.get(el.id);
      if (arr) {
        for (let ai = 0; ai < arr.length; ai++) {
          const lbl = nodes[arr[ai]];
          push(lbl.innerText || lbl.textContent);
        }
      }
    }
    if (closestLabel[idx] !== EMPTY) {
      const pLbl = nodes[closestLabel[idx]];
      push(pLbl.innerText || pLbl.textContent);
    }
    if (isFieldCtrl(el) && isVisible(el)) {
      const myCanon = ownerCombo[idx] !== EMPTY ? ownerCombo[idx] : idx;
      let prevAnc = idx;
      let anc = parentIdx[idx];
      for (let d = 0; anc !== EMPTY && d < 4; d += 1, prevAnc = anc, anc = parentIdx[anc]) {
        const ancEl = nodes[anc];
        if (GROUP_STOP_TAGS.has(ancEl.tagName) || ancEl.getAttribute?.("role") === "dialog") break;
        const sf = subField[anc];
        if (sf === MANY) break;
        if (sf === myCanon) {
          const blockTexts = [];
          const walk = (nIdx, blockIdx) => {
            if (nIdx === idx || inListbox[nIdx]) return;
            const node = nodes[nIdx];
            let nonPathCount = 0;
            for (let c = firstChild[nIdx]; c !== EMPTY; c = nextSibling[c]) {
              if (c !== blockIdx) nonPathCount++;
            }
            if (nonPathCount === 0) {
              const t = norm(node.innerText || node.textContent);
              if (t && t !== "清除" && t !== "clear") {
                push(t);
                blockTexts.push(t);
              }
              return;
            }
            for (let c = firstChild[nIdx]; c !== EMPTY; c = nextSibling[c]) {
              if (c !== blockIdx) walk(c, EMPTY);
            }
            const nodeT = norm(node.innerText || node.textContent);
            if (nodeT && nIdx !== blockIdx) push(nodeT);
          };
          for (let c = firstChild[anc]; c !== EMPTY; c = nextSibling[c]) {
            if (c !== prevAnc) walk(c, EMPTY);
          }
          if (blockTexts.length > 0) push(blockTexts.join(" "));
          break;
        }
      }
    }
    const sIdx = el.tagName === "SVG" ? idx : svgDirect[idx];
    if (sIdx !== EMPTY) {
      const svg = nodes[sIdx];
      push(svg.getAttribute?.("aria-label"));
      const svgTitle = svg.querySelector?.("title");
      if (svgTitle) push(svgTitle.textContent);
    }
    matchCache.set(idx, out);
    return out;
  };

  const classifyIdx = (idx) => {
    const strs = getMatchStrings(idx);
    let hasSubstr = false;
    for (let i = 0; i < strs.length; i++) {
      const s = strs[i];
      if (s === query) return "exact";
      if (s.includes(query)) hasSubstr = true;
    }
    return hasSubstr ? "substr" : null;
  };

  const exactIds = [];
  const substrIds = [];
  const seenExact = new Set();
  const seenSubstr = new Set();
  const recordIdx = (idx, tier) => {
    if (idx < 0 || !isVisible(nodes[idx])) return;
    if (SKIP_ANCESTORS.has(nodes[idx].tagName)) return;
    if (tier === "exact") {
      if (!seenExact.has(idx)) {
        seenExact.add(idx);
        exactIds.push(idx);
      }
    } else if (tier === "substr") {
      if (!seenSubstr.has(idx)) {
        seenSubstr.add(idx);
        substrIds.push(idx);
      }
    }
  };

  for (let i = 0; i < N; i++) {
    const el = nodes[i];
    if (SKIP_ANCESTORS.has(el.tagName)) continue;
    const inter = isInteractive(el);
    if (inter) {
      if (isVisible(el)) {
        const tier = classifyIdx(i);
        if (tier) recordIdx(i, tier);
      }
    } else if (isLeafProbe(el)) {
      const leafTier = classifyIdx(i);
      if (leafTier && isVisible(el)) {
        let cur = parentIdx[i];
        let interactiveAnc = EMPTY;
        while (cur !== EMPTY && !SKIP_ANCESTORS.has(nodes[cur].tagName)) {
          if (isInteractive(nodes[cur])) {
            interactiveAnc = cur;
            break;
          }
          cur = parentIdx[cur];
        }
        if (interactiveAnc !== EMPTY) {
          const ancTier = classifyIdx(interactiveAnc);
          recordIdx(interactiveAnc, leafTier === "exact" || ancTier === "exact" ? "exact" : "substr");
        }
      }
    }
  }

  if (exactIds.length === 0 && substrIds.length === 0) {
    for (let i = 0; i < N; i++) {
      const el = nodes[i];
      const tag = el.tagName;
      if (tag !== "LI" && tag !== "DIV" && tag !== "SPAN") continue;
      if (SKIP_ANCESTORS.has(tag)) continue;
      const cs = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (!cs || cs.cursor !== "pointer") continue;
      if (!isVisible(el)) continue;
      const tier = classifyIdx(i);
      if (tier) recordIdx(i, tier);
    }
    const prunePtr = (list) => {
      if (list.length <= 1) return list;
      const set = new Set(list);
      const pruned = new Set();
      for (const id of list) {
        let p = parentIdx[id];
        while (p !== EMPTY) {
          if (set.has(p)) pruned.add(p);
          p = parentIdx[p];
        }
      }
      return list.filter((id) => !pruned.has(id));
    };
    const pExact = prunePtr(exactIds);
    exactIds.length = 0;
    exactIds.push(...pExact);
    const pSub = prunePtr(substrIds);
    substrIds.length = 0;
    substrIds.push(...pSub);
  }

  let candIds = exactIds.length > 0 ? exactIds : substrIds;

  // O(C * depth) containment pruning
  if (candIds.length > 1) {
    const candSet = new Set(candIds);
    const prunedOuter = new Set();
    for (let ci = 0; ci < candIds.length; ci++) {
      const innerIdx = candIds[ci];
      const innerEl = nodes[innerIdx];
      const innerSpec = isSpecificInteractive(innerEl);
      let anc = parentIdx[innerIdx];
      while (anc !== EMPTY) {
        if (candSet.has(anc)) {
          const outerEl = nodes[anc];
          if (
            (outerEl.tagName === "SELECT" && innerEl.tagName === "OPTION") ||
            (outerEl.tagName === "LABEL" && (innerEl.tagName === "OPTION" || innerEl.tagName === "SELECT")) ||
            isWrapperEl(outerEl) ||
            (innerSpec && !isSpecificInteractive(outerEl))
          ) {
            prunedOuter.add(anc);
          }
        }
        anc = parentIdx[anc];
      }
    }
    if (prunedOuter.size > 0) {
      candIds = candIds.filter((id) => !prunedOuter.has(id));
    }
  }

  // Collapse paired <label for=id> + its associated control (same control in HTML semantics)
  if (candIds.length > 1) {
    const candSet = new Set(candIds);
    const dropLabels = new Set();
    for (let ci = 0; ci < candIds.length; ci++) {
      const lid = candIds[ci];
      const el = nodes[lid];
      if (el.tagName !== "LABEL") continue;
      let ctrlIdx = el.control ? nodeToId.get(el.control) : undefined;
      if (ctrlIdx === undefined) {
        const f = el.htmlFor || el.getAttribute?.("for");
        if (f) {
          const ctrlEl = getByIdInSameRoot(lid, f);
          if (ctrlEl) ctrlIdx = nodeToId.get(ctrlEl);
        }
      }
      if (ctrlIdx !== undefined && candSet.has(ctrlIdx)) {
        dropLabels.add(lid);
      }
    }
    if (dropLabels.size > 0) {
      candIds = candIds.filter((id) => !dropLabels.has(id));
    }
  }

  let cands = candIds.map((id) => nodes[id]);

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
    const tabCands = cands.filter(isTabEl);
    if (tabCands.length > 0) cands = tabCands;
  }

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
  let targetIdx = nodeToId.get(target);

  if (
    target.matches?.('[role="listitem"], .nav-entry') &&
    !target.getAttribute?.("href") &&
    !target.getAttribute?.("onclick")
  ) {
    const innerLinks = Array.from(
      target.querySelectorAll?.('a[href], button, [role="button"], [role="tab"]') || [],
    ).filter(isVisible);
    if (innerLinks.length > 0) {
      const matchingLink = innerLinks.find((lnk) => {
        const lid = nodeToId.get(lnk);
        return lid !== undefined && classifyIdx(lid) !== null;
      });
      target =
        matchingLink || innerLinks.find((lnk) => lnk.tagName === "A" && lnk.getAttribute("href")) || innerLinks[0];
      targetIdx = nodeToId.get(target) ?? targetIdx;
    }
  }

  if (pointsToFileInput(targetIdx)) {
    return {
      ok: false,
      fallbackToUia: true,
      reason: "file_dialog_requires_uia",
    };
  }

  if (target.disabled || target.matches?.(":disabled") || target.getAttribute?.("aria-disabled") === "true") {
    return { ok: false, reason: "click_target_disabled" };
  }
  // A timeout can lose the IPC reply after a real event. Keep a receipt in this document.
  if (step.__cuaAttempt) {
    const { id, deadline } = step.__cuaAttempt;
    if (Date.now() >= deadline) return { ok: false, reason: "execute_script_timeout" };
    const receipts = (globalThis.__cuaMutationReceipts ||= new Map());
    if (receipts.has(id)) {
      return { ok: true, skippedReplay: true, mayNavigate: false, tagName: target.tagName };
    }
    if (receipts.size >= 32) {
      for (const [key, expiry] of receipts) if (expiry < Date.now()) receipts.delete(key);
    }
    receipts.set(id, deadline + 15000);
  }
  const role = target.getAttribute?.("role");
  const type = String(target.type || target.getAttribute?.("type") || "").toLowerCase();
  const isLocalControl =
    target.tagName === "OPTION" ||
    (target.tagName === "INPUT" && (type === "checkbox" || type === "radio")) ||
    ["option", "checkbox", "radio", "tab", "combobox", "switch"].includes(role);
  const mayNavigate =
    !isLocalControl ||
    type === "submit" ||
    target.hasAttribute?.("href") === true ||
    Boolean(target.getAttribute?.("href") || target.closest?.("a[href]"));

  if (target.tagName === "OPTION") {
    const parentSelect = target.closest?.("select");
    if (parentSelect) {
      const prevSelected = Boolean(target.selected);
      const prevVal = parentSelect.value;
      parentSelect.focus?.({ preventScroll: true });
      target.selected = true;
      if (target.value !== undefined) {
        const selProto = window.HTMLSelectElement?.prototype;
        const selDesc = selProto ? Object.getOwnPropertyDescriptor(selProto, "value") : null;
        if (selDesc && typeof selDesc.set === "function") {
          selDesc.set.call(parentSelect, target.value);
        } else {
          parentSelect.value = target.value;
        }
      }
      if (!prevSelected || prevVal !== parentSelect.value) {
        parentSelect.dispatchEvent(new Event("input", { bubbles: true }));
        parentSelect.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return {
        ok: true,
        tagName: target.tagName,
        mayNavigate,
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
    mayNavigate,
    text: norm(target.innerText || target.textContent || "").slice(0, 80),
  };
}

export function pageTypeStep(step) {
  const norm = (v) => String(v || "").replace(/\s+/g, " ").trim().toLowerCase();
  const query = norm(step?.query ?? step?.target ?? step?.field ?? step?.placeholder ?? "");
  const textVal = String(step?.text ?? "");

  const GROUP_STOP_TAGS = new Set(["HTML", "BODY", "MAIN", "HEADER", "NAV", "FORM", "DIALOG"]);
  const isInputCtrl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const t = String(el.type || "").toLowerCase();
    if (el.tagName === "INPUT") return t !== "hidden" && t !== "file" && t !== "button" && t !== "submit";
    return el.tagName === "TEXTAREA" || el.getAttribute?.("contenteditable") === "true";
  };

  const visMemo = new WeakMap();
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (visMemo.has(el)) return visMemo.get(el);
    let res = true;
    const cs = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) {
      res = false;
    } else if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) res = false;
    }
    visMemo.set(el, res);
    return res;
  };

  const roots = [document];
  const nodes = [];
  const nodeToId = new Map();
  const nodeRoot = [];
  const byIdByRoot = new Map();
  const addNode = (el, root) => {
    if (!el || el.nodeType !== 1 || nodeToId.has(el)) return -1;
    const id = nodes.length;
    nodes.push(el);
    nodeToId.set(el, id);
    nodeRoot.push(root);
    if (el.id) {
      let m = byIdByRoot.get(root);
      if (!m) {
        m = new Map();
        byIdByRoot.set(root, m);
      }
      if (!m.has(el.id)) m.set(el.id, id);
    }
    return id;
  };
  for (let ri = 0; ri < roots.length; ri++) {
    const root = roots[ri];
    const list = root.querySelectorAll ? root.querySelectorAll("*") : [];
    const rootStart = nodes.length;
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (el.shadowRoot && !roots.includes(el.shadowRoot)) roots.push(el.shadowRoot);
      addNode(el, root);
    }
    for (let k = rootStart; k < nodes.length; k++) {
      const chs = nodes[k].children;
      if (chs && chs.length) {
        for (let ci = 0; ci < chs.length; ci++) {
          const ch = chs[ci];
          if (ch && ch.shadowRoot && !roots.includes(ch.shadowRoot)) roots.push(ch.shadowRoot);
          addNode(ch, root);
        }
      }
    }
  }

  const N = nodes.length;
  const EMPTY = -1;
  const MANY = -2;
  const parentIdx = new Int32Array(N).fill(EMPTY);
  const firstChild = new Int32Array(N).fill(EMPTY);
  const lastChild = new Int32Array(N).fill(EMPTY);
  const nextSibling = new Int32Array(N).fill(EMPTY);
  const topIds = [];
  for (let i = 0; i < N; i++) {
    const el = nodes[i];
    let pId = EMPTY;
    if (el.parentElement && nodeToId.has(el.parentElement)) pId = nodeToId.get(el.parentElement);
    else if (nodeRoot[i] !== document && nodeRoot[i].host && nodeToId.has(nodeRoot[i].host)) {
      pId = nodeToId.get(nodeRoot[i].host);
    }
    parentIdx[i] = pId;
    if (pId >= 0) {
      if (firstChild[pId] === EMPTY) firstChild[pId] = i;
      else nextSibling[lastChild[pId]] = i;
      lastChild[pId] = i;
    } else topIds.push(i);
  }

  const postorder = new Int32Array(N);
  let postLen = 0;
  const closestLabel = new Int32Array(N).fill(EMPTY);
  const visited = new Uint8Array(N);
  const stk = [];
  for (let ti = topIds.length - 1; ti >= 0; ti--) stk.push(topIds[ti]);
  while (stk.length > 0) {
    const item = stk.pop();
    if (item < 0) {
      postorder[postLen++] = ~item;
      continue;
    }
    if (visited[item]) continue;
    visited[item] = 1;
    const pId = parentIdx[item];
    if (pId >= 0) closestLabel[item] = nodes[pId].tagName === "LABEL" ? pId : closestLabel[pId];
    stk.push(~item);
    for (let ch = firstChild[item]; ch !== EMPTY; ch = nextSibling[ch]) stk.push(ch);
  }

  const joinSole = (a, b) => (a === EMPTY ? b : b === EMPTY ? a : a === b ? a : MANY);
  const subInput = new Int32Array(N).fill(EMPTY);
  const candidateIds = [];
  const selfInput = new Int32Array(N).fill(EMPTY);
  for (let i = 0; i < N; i++) {
    const el = nodes[i];
    if (isInputCtrl(el) && isVisible(el)) {
      selfInput[i] = i;
      candidateIds.push(i);
    }
  }
  for (let pi = 0; pi < postLen; pi++) {
    const i = postorder[pi];
    let acc = selfInput[i];
    for (let ch = firstChild[i]; ch !== EMPTY; ch = nextSibling[ch]) acc = joinSole(acc, subInput[ch]);
    subInput[i] = acc;
  }

  const labelsByForRoot = new Map();
  for (let ri = 0; ri < roots.length; ri++) {
    const root = roots[ri];
    const fMap = new Map();
    const lbls = root.querySelectorAll ? root.querySelectorAll("label") : [];
    for (let i = 0; i < lbls.length; i++) {
      const lIdx = nodeToId.get(lbls[i]);
      if (lIdx === undefined) continue;
      const f = lbls[i].htmlFor || lbls[i].getAttribute?.("for") || "";
      if (f) {
        let arr = fMap.get(f);
        if (!arr) {
          arr = [];
          fMap.set(f, arr);
        }
        arr.push(lIdx);
      }
    }
    labelsByForRoot.set(root, fMap);
  }

  const getByIdInSameRoot = (idx, refId) => {
    if (!refId) return null;
    const idMap = byIdByRoot.get(nodeRoot[idx]);
    if (idMap && idMap.has(refId)) return nodes[idMap.get(refId)];
    return (nodes[idx].getRootNode?.() || document).getElementById?.(refId) || null;
  };

  const getFieldLabels = (idx) => {
    const el = nodes[idx];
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
      for (const lbl of el.labels) push(lbl.innerText || lbl.textContent);
    }
    if (el.id) {
      const arr = labelsByForRoot.get(nodeRoot[idx])?.get(el.id);
      if (arr) {
        for (let ai = 0; ai < arr.length; ai++) push(nodes[arr[ai]].innerText || nodes[arr[ai]].textContent);
      }
    }
    const labelledBy = el.getAttribute?.("aria-labelledby");
    if (labelledBy) {
      const refTexts = [];
      for (const refId of String(labelledBy).split(/\s+/).filter(Boolean)) {
        const refEl = getByIdInSameRoot(idx, refId);
        if (refEl) {
          const t = refEl.innerText || refEl.textContent;
          push(t);
          if (norm(t)) refTexts.push(norm(t));
        }
      }
      if (refTexts.length > 1) push(refTexts.join(" "));
    }
    if (closestLabel[idx] !== EMPTY) {
      const pLbl = nodes[closestLabel[idx]];
      push(pLbl.innerText || pLbl.textContent);
    }
    let prevAnc = idx;
    let anc = parentIdx[idx];
    for (let d = 0; anc !== EMPTY && d < 10; d += 1, prevAnc = anc, anc = parentIdx[anc]) {
      const ancEl = nodes[anc];
      if (GROUP_STOP_TAGS.has(ancEl.tagName) || ancEl.getAttribute?.("role") === "dialog") break;
      const si = subInput[anc];
      if (si === MANY) break;
      if (si === idx) {
        const beforeLen = out.length;
        for (let cIdx = firstChild[anc]; cIdx !== EMPTY; cIdx = nextSibling[cIdx]) {
          if (cIdx === prevAnc) continue;
          const ch = nodes[cIdx];
          if (ch.getAttribute?.("role") === "listbox") continue;
          push(ch.innerText || ch.textContent);
        }
        if (out.length > beforeLen) break;
      }
    }
    return out;
  };

  let target = null;
  if (!query) {
    if (candidateIds.length === 1 || step?.allowFirst) {
      target = candidateIds.length > 0 ? nodes[candidateIds[0]] : null;
    }
  } else {
    const exact = [];
    const substr = [];
    for (let ci = 0; ci < candidateIds.length; ci++) {
      const id = candidateIds[ci];
      const labels = getFieldLabels(id);
      if (labels.some((l) => l === query)) exact.push(nodes[id]);
      else if (labels.some((l) => l.includes(query))) substr.push(nodes[id]);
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

  if (target.disabled || target.readOnly || target.matches?.(":disabled")) {
    return { ok: false, reason: "type_target_not_editable" };
  }
  // A timeout can lose the IPC reply after a real event. Keep a receipt in this document.
  if (step.__cuaAttempt) {
    const { id, deadline } = step.__cuaAttempt;
    if (Date.now() >= deadline) return { ok: false, reason: "execute_script_timeout" };
    const receipts = (globalThis.__cuaMutationReceipts ||= new Map());
    if (receipts.has(id)) {
      return { ok: true, skippedReplay: true, tagName: target.tagName };
    }
    if (receipts.size >= 32) {
      for (const [key, expiry] of receipts) if (expiry < Date.now()) receipts.delete(key);
    }
    receipts.set(id, deadline + 15000);
  }
  target.focus?.({ preventScroll: true });

  if (target.tagName !== "INPUT" && target.tagName !== "TEXTAREA") {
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
    target.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  }
  target.dispatchEvent(new Event("change", { bubbles: true, composed: true }));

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
  let active = document.activeElement || document.body;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  if (!active) return { ok: false, reason: "no_active_element" };
  // A timeout can lose the IPC reply after a real event. Keep a receipt in this document.
  if (step.__cuaAttempt) {
    const { id, deadline } = step.__cuaAttempt;
    if (Date.now() >= deadline) return { ok: false, reason: "execute_script_timeout" };
    const receipts = (globalThis.__cuaMutationReceipts ||= new Map());
    if (receipts.size >= 32) {
      for (const [key, expiry] of receipts) if (expiry < Date.now()) receipts.delete(key);
    }
    receipts.set(id, deadline + 15000);
  }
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

function pageReadTextStep(maxChars, includeAria = false, patternSource = null) {
  // Chromium serializes each injected function. Discover open roots once per injection.
  const roots = [document];
  for (const root of roots) {
    for (const el of root.querySelectorAll?.("*") || []) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  const parts = [String(document.body?.innerText || "")];
  for (const root of roots.slice(1)) {
    if (root.host?.checkVisibility && !root.host.checkVisibility() &&
        window.getComputedStyle(root.host).display !== "contents") continue;
    for (const child of root.childNodes || root.children || []) {
      if (child.nodeType === 8 || ["STYLE", "SCRIPT", "TEMPLATE"].includes(child.tagName)) continue;
      if (child.checkVisibility && !child.checkVisibility() && window.getComputedStyle(child).display !== "contents") continue;
      const value = child.nodeType === 3 ? child.textContent?.trim() : child.innerText;
      if (value && !parts[0].includes(value)) parts.push(value);
    }
  }
  const raw = parts.join("\n");
  if (patternSource !== null) {
    try {
      return new RegExp(patternSource, "i").test(raw);
    } catch {
      return raw.toLowerCase().includes(patternSource.toLowerCase());
    }
  }
  const cleaned = raw
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (includeAria === true && typeof document.querySelectorAll === "function") {
    const ariaItems = [];
    const seen = new Set();
    for (const el of roots.flatMap((root) => Array.from(root.querySelectorAll('[aria-label*="@"]')))) {
      const lbl = String(el?.getAttribute?.("aria-label") || "").replace(/\s+/g, " ").trim();
      if (lbl && !seen.has(lbl)) {
        seen.add(lbl);
        ariaItems.push(`[aria: ${lbl}]`);
        if (ariaItems.length >= 3) break;
      }
    }
    if (ariaItems.length > 0) {
      return `${ariaItems.join("\n")}\n${cleaned}`.trim().slice(0, maxChars);
    }
  }
  return cleaned.slice(0, maxChars);
}

export function pageReadFieldsStep() {
  const norm = (v) => String(v || "").replace(/\s+/g, " ").trim();
  const STOP = new Set(["HTML", "BODY", "MAIN", "HEADER", "NAV", "FORM", "DIALOG"]);
  const GROUP_MAX_DEPTH = 10;
  const MANY = {};

  const isFileInput = (el) =>
    Boolean(el && el.tagName === "INPUT" && String(el.type || "").toLowerCase() === "file");

  const isInputCtrl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const t = String(el.type || "").toLowerCase();
    if (el.tagName === "INPUT") return t !== "hidden" && t !== "file" && t !== "button" && t !== "submit";
    return el.tagName === "TEXTAREA" || el.getAttribute?.("contenteditable") === "true";
  };

  const isFieldCtrl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (isInputCtrl(el) || el.tagName === "SELECT") return true;
    const r = el.getAttribute?.("role");
    return r === "combobox" || el.getAttribute?.("aria-haspopup") === "listbox";
  };

  const visMemo = new WeakMap();
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (visMemo.has(el)) return visMemo.get(el);
    let res = true;
    const cs = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) {
      res = false;
    } else if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) res = false;
    }
    visMemo.set(el, res);
    return res;
  };

  // O(N) flat discovery + O(K * depth) sparse upward saturation (0 per-node tree allocations)
  const roots = [document];
  const rootParent = new Map();
  const labelsByForByRoot = new Map();
  const fieldItems = [];
  const fileItems = [];
  const seenFields = new Set();
  const seenFiles = new Set();
  for (let ri = 0; ri < roots.length; ri++) {
    const root = roots[ri];
    const list = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (!el || el.nodeType !== 1) continue;
      if (el.shadowRoot && !rootParent.has(el.shadowRoot)) {
        rootParent.set(el.shadowRoot, el);
        roots.push(el.shadowRoot);
      }
      if (el.tagName === "LABEL") {
        const f = el.htmlFor || el.getAttribute?.("for") || "";
        if (f) {
          let fm = labelsByForByRoot.get(root);
          if (!fm) {
            fm = new Map();
            labelsByForByRoot.set(root, fm);
          }
          let arr = fm.get(f);
          if (!arr) {
            arr = [];
            fm.set(f, arr);
          }
          arr.push(el);
        }
      }
      if (isFieldCtrl(el) && isVisible(el) && !seenFields.has(el)) {
        seenFields.add(el);
        fieldItems.push({ el, root });
      }
      if (isFileInput(el) && !seenFiles.has(el)) {
        seenFiles.add(el);
        fileItems.push({ el, root });
      }
    }
  }

  const getParentAndRoot = (el, curRoot) => {
    if (el.parentElement) return { p: el.parentElement, r: curRoot };
    const r = curRoot && curRoot !== document ? curRoot : el.getRootNode?.();
    if (r && r !== document) {
      const host = r.host || rootParent.get(r);
      if (host) return { p: host, r: host.getRootNode?.() || document };
    }
    return { p: null, r: document };
  };

  const getOuterCombo = (el, startRoot) => {
    let outerCombo = null;
    let curRoot = startRoot;
    let step = getParentAndRoot(el, curRoot);
    while (step.p) {
      const anc = step.p;
      curRoot = step.r;
      const rAttr = anc.getAttribute?.("role");
      if ((rAttr === "combobox" || anc.getAttribute?.("aria-haspopup") === "listbox") && isVisible(anc)) {
        outerCombo = anc;
      }
      step = getParentAndRoot(anc, curRoot);
    }
    return outerCombo;
  };

  const subField = new Map();
  const topFieldItems = [];
  for (let fi = 0; fi < fieldItems.length; fi++) {
    const item = fieldItems[fi];
    const outerCombo = getOuterCombo(item.el, item.root);
    const canon = outerCombo || item.el;
    if (!outerCombo) topFieldItems.push(item);
    let cur = item.el;
    let curRoot = item.root;
    while (cur) {
      const prev = subField.get(cur);
      if (prev === MANY || prev === canon) break;
      subField.set(cur, prev === undefined ? canon : MANY);
      const next = getParentAndRoot(cur, curRoot);
      cur = next.p;
      curRoot = next.r;
    }
  }

  const subFile = new Map();
  for (let fi = 0; fi < fileItems.length; fi++) {
    const item = fileItems[fi];
    let cur = item.el;
    let curRoot = item.root;
    while (cur) {
      const prev = subFile.get(cur);
      if (prev === MANY || prev === item.el) break;
      subFile.set(cur, prev === undefined ? item.el : MANY);
      const next = getParentAndRoot(cur, curRoot);
      cur = next.p;
      curRoot = next.r;
    }
  }

  const getByIdInSameRoot = (el, startRoot, refId) => {
    if (!refId) return null;
    const r = el.getRootNode?.() || startRoot || document;
    return r.getElementById?.(refId) || document.getElementById?.(refId) || null;
  };

  const extractWrapLabelText = (lbl, ctrlEl) => {
    if (!lbl) return "";
    const walkLabel = (node) => {
      if (!node || node === ctrlEl || ctrlEl?.contains?.(node)) return "";
      if (node.nodeType === 3) return String(node.textContent || "");
      if (node.nodeType !== 1) return "";
      const roleAttr = node.getAttribute?.("role");
      if (node.tagName === "STYLE" || node.tagName === "SCRIPT" || roleAttr === "listbox") return "";
      if (node.childNodes && node.childNodes.length > 0) {
        let s = "";
        for (let ci = 0; ci < node.childNodes.length; ci++) s += " " + walkLabel(node.childNodes[ci]);
        return s;
      }
      if (node.children && node.children.length > 0) {
        let s = "";
        for (let ci = 0; ci < node.children.length; ci++) s += " " + walkLabel(node.children[ci]);
        return s;
      }
      return String(node.innerText || node.textContent || "");
    };
    const walked = norm(walkLabel(lbl));
    if (walked) return walked;
    const ctrlTxt = norm(ctrlEl?.innerText || ctrlEl?.textContent);
    const fullTxt = norm(lbl.innerText || lbl.textContent);
    if (ctrlTxt && fullTxt && fullTxt !== ctrlTxt && fullTxt.includes(ctrlTxt)) {
      const stripped = norm(fullTxt.replace(ctrlTxt, " "));
      if (stripped) return stripped;
    }
    return fullTxt === ctrlTxt ? "" : fullTxt;
  };

  const getLabelByFor = (el, startRoot) => {
    if (!el?.id) return "";
    const r = el.getRootNode?.() || startRoot || document;
    const arr = labelsByForByRoot.get(r)?.get(el.id);
    if (!arr) return "";
    for (let li = 0; li < arr.length; li++) {
      const t = norm(arr[li].innerText || arr[li].textContent);
      if (t) return t;
    }
    return "";
  };

  const getLabelledByText = (el, startRoot) => {
    const lb = el?.getAttribute?.("aria-labelledby");
    if (!lb) return "";
    return lb
      .split(/\s+/)
      .map((id) => {
        const ref = getByIdInSameRoot(el, startRoot, id);
        return norm(ref?.innerText || ref?.textContent);
      })
      .filter(Boolean)
      .join(" ");
  };

  const getDirectLabel = (el, startRoot) => {
    if (!el) return "";
    const byId = getLabelledByText(el, startRoot);
    if (byId) return byId;
    const aria = norm(el.getAttribute?.("aria-label"));
    if (aria) return aria;
    if (el.labels && el.labels.length > 0) {
      const t = norm(el.labels[0].innerText || el.labels[0].textContent);
      if (t) return t;
    }
    return getLabelByFor(el, startRoot);
  };

  const getLabel = (el, startRoot, innerInput = null) => {
    const direct = getDirectLabel(el, startRoot);
    if (direct) return direct;
    if (innerInput) {
      const innerDirect = getDirectLabel(innerInput, innerInput.getRootNode?.() || startRoot);
      if (innerDirect) return innerDirect;
    }
    const wrapLabel = el.closest?.("label") || innerInput?.closest?.("label");
    if (wrapLabel) {
      const wt = extractWrapLabelText(wrapLabel, el);
      if (wt) return wt;
    }
    let prevAnc = el;
    let curRoot = startRoot;
    let step = getParentAndRoot(el, curRoot);
    for (let d = 0; step.p && d < GROUP_MAX_DEPTH; d += 1) {
      const anc = step.p;
      curRoot = step.r;
      if (STOP.has(anc.tagName) || anc.getAttribute?.("role") === "dialog") break;
      const sf = subField.get(anc);
      if (sf === MANY) break;
      if (sf === el) {
        const parts = [];
        const chs = anc.children || [];
        for (let ci = 0; ci < chs.length; ci++) {
          const ch = chs[ci];
          if (ch === prevAnc || ch.getAttribute?.("role") === "listbox") continue;
          const t = norm(ch.innerText || ch.textContent);
          if (t && t !== "清除" && t !== "clear") parts.push(t);
        }
        if (parts.length > 0) return parts.join(" ");
      }
      prevAnc = anc;
      step = getParentAndRoot(anc, curRoot);
    }
    return norm(
      el.getAttribute?.("placeholder") ||
        el.getAttribute?.("name") ||
        el.id ||
        innerInput?.getAttribute?.("placeholder") ||
        innerInput?.getAttribute?.("name") ||
        innerInput?.id ||
        "",
    );
  };

  const fieldsOut = topFieldItems.map(({ el, root }) => {
    const role = el.getAttribute?.("role") || el.tagName.toLowerCase();
    const isNativeValCtrl = el.tagName === "SELECT" || el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    const innerInput = isNativeValCtrl ? null : el.querySelector?.("input, textarea") || null;
    let val = "";
    if (el.tagName === "SELECT") {
      const selOpt = el.options?.[el.selectedIndex];
      val = norm(selOpt?.text || selOpt?.value || el.value || "");
    } else if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
      val = el.checked ? "checked" : "unchecked";
    } else if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      val = norm(el.value);
    } else {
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
      label: getLabel(el, root, innerInput),
      value: val,
      placeholder: el.getAttribute?.("placeholder") || null,
      id: el.id || null,
      name: el.getAttribute?.("name") || null,
      disabled: Boolean(el.disabled),
    };
  });

  const isHiddenAncestor = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden === true) return true;
    const cs = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
    return Boolean(cs && (cs.display === "none" || cs.visibility === "hidden"));
  };
  const hasVisibleAnchor = ({ el, root }) => {
    let cur = el;
    let curRoot = root;
    for (let d = 0; cur && d < 6; d += 1) {
      if (d > 0 && (STOP.has(cur.tagName) || cur.getAttribute?.("role") === "dialog" || isHiddenAncestor(cur))) {
        return false;
      }
      if (isVisible(cur)) return true;
      const next = getParentAndRoot(cur, curRoot);
      cur = next.p;
      curRoot = next.r;
    }
    return false;
  };
  const visibleFiles = fileItems.filter(hasVisibleAnchor);
  const fileCands = visibleFiles.length > 0 ? visibleFiles : fileItems;
  const getFileLabel = (el, startRoot) => {
    const aria = norm(el.getAttribute?.("aria-label"));
    if (aria) return aria;
    if (el.labels && el.labels.length > 0) {
      const t = norm(el.labels[0].innerText || el.labels[0].textContent);
      if (t) return t;
    }
    const lb = el.getAttribute?.("aria-labelledby");
    if (lb) {
      const t = lb
        .split(/\s+/)
        .map((id) => {
          const ref = getByIdInSameRoot(el, startRoot, id);
          return norm(ref?.innerText || ref?.textContent);
        })
        .filter(Boolean)
        .join(" ");
      if (t) return t;
    }
    let prevAnc = el;
    let curRoot = startRoot;
    let step = getParentAndRoot(el, curRoot);
    for (let d = 0; step.p && d < 12; d += 1) {
      const anc = step.p;
      curRoot = step.r;
      if (STOP.has(anc.tagName) || anc.getAttribute?.("role") === "dialog") break;
      const sf = subFile.get(anc);
      if (sf === MANY) break;
      if (sf === el) {
        const parts = [];
        const chs = anc.children || [];
        for (let ci = 0; ci < chs.length; ci++) {
          const ch = chs[ci];
          if (ch === prevAnc) continue;
          const t = norm(ch.innerText || ch.textContent);
          if (t) parts.push(t);
        }
        if (parts.length > 0) return parts.join(" ");
      }
      prevAnc = anc;
      step = getParentAndRoot(anc, curRoot);
    }
    return norm(el.getAttribute?.("accept") || el.getAttribute?.("name") || el.id || "");
  };

  for (const { el, root } of fileCands) {
    const fileNames = el.files?.length
      ? Array.from(el.files)
          .map((f) => f.name)
          .join(", ")
      : "";
    fieldsOut.push({
      role: "file",
      label: getFileLabel(el, root),
      value: fileNames,
      placeholder: el.getAttribute?.("accept") || null,
      id: el.id || null,
      name: el.getAttribute?.("name") || null,
      disabled: Boolean(el.disabled),
    });
  }

  return fieldsOut;
}

function uint8ToBase64(bytes) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const sub = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

export function pageResolveFileUploadTarget(step, uploadId) {
  const norm = (v) => String(v || "").replace(/\s+/g, " ").trim().toLowerCase();
  const query = norm(step?.query ?? step?.target ?? step?.field ?? "");
  const STOP = new Set(["HTML", "BODY", "MAIN", "HEADER", "NAV", "FORM", "DIALOG"]);
  const isFileInput = (el) =>
    Boolean(el && el.tagName === "INPUT" && String(el.type || "").toLowerCase() === "file");

  const visMemo = new WeakMap();
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (visMemo.has(el)) return visMemo.get(el);
    let res = true;
    const cs = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) res = false;
    else if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) res = false;
    }
    visMemo.set(el, res);
    return res;
  };

  const roots = [document];
  const nodes = [];
  const nodeToId = new Map();
  const nodeRoot = [];
  const byIdByRoot = new Map();
  const addNode = (el, root) => {
    if (!el || el.nodeType !== 1 || nodeToId.has(el)) return -1;
    const id = nodes.length;
    nodes.push(el);
    nodeToId.set(el, id);
    nodeRoot.push(root);
    if (el.id) {
      let m = byIdByRoot.get(root);
      if (!m) {
        m = new Map();
        byIdByRoot.set(root, m);
      }
      if (!m.has(el.id)) m.set(el.id, id);
    }
    return id;
  };
  for (let ri = 0; ri < roots.length; ri++) {
    const root = roots[ri];
    const list = root.querySelectorAll ? root.querySelectorAll("*") : [];
    const rootStart = nodes.length;
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (el.shadowRoot && !roots.includes(el.shadowRoot)) roots.push(el.shadowRoot);
      addNode(el, root);
    }
    for (let k = rootStart; k < nodes.length; k++) {
      const chs = nodes[k].children;
      if (chs && chs.length) {
        for (let ci = 0; ci < chs.length; ci++) {
          const ch = chs[ci];
          if (ch && ch.shadowRoot && !roots.includes(ch.shadowRoot)) roots.push(ch.shadowRoot);
          addNode(ch, root);
        }
      }
    }
  }

  const N = nodes.length;
  const EMPTY = -1;
  const MANY = -2;
  const parentIdx = new Int32Array(N).fill(EMPTY);
  const firstChild = new Int32Array(N).fill(EMPTY);
  const lastChild = new Int32Array(N).fill(EMPTY);
  const nextSibling = new Int32Array(N).fill(EMPTY);
  const topIds = [];
  const fileIds = [];
  for (let i = 0; i < N; i++) {
    const el = nodes[i];
    if (isFileInput(el)) fileIds.push(i);
    let pId = EMPTY;
    if (el.parentElement && nodeToId.has(el.parentElement)) pId = nodeToId.get(el.parentElement);
    else if (nodeRoot[i] !== document && nodeRoot[i].host && nodeToId.has(nodeRoot[i].host)) {
      pId = nodeToId.get(nodeRoot[i].host);
    }
    parentIdx[i] = pId;
    if (pId >= 0) {
      if (firstChild[pId] === EMPTY) firstChild[pId] = i;
      else nextSibling[lastChild[pId]] = i;
      lastChild[pId] = i;
    } else topIds.push(i);
  }
  if (fileIds.length === 0) {
    return { ok: false, reason: "upload_target_not_found", query: step?.query };
  }

  const postorder = new Int32Array(N);
  let postLen = 0;
  const closestLabel = new Int32Array(N).fill(EMPTY);
  const visited = new Uint8Array(N);
  const stk = [];
  for (let ti = topIds.length - 1; ti >= 0; ti--) stk.push(topIds[ti]);
  while (stk.length > 0) {
    const item = stk.pop();
    if (item < 0) {
      postorder[postLen++] = ~item;
      continue;
    }
    if (visited[item]) continue;
    visited[item] = 1;
    const pId = parentIdx[item];
    if (pId >= 0) closestLabel[item] = nodes[pId].tagName === "LABEL" ? pId : closestLabel[pId];
    stk.push(~item);
    for (let ch = firstChild[item]; ch !== EMPTY; ch = nextSibling[ch]) stk.push(ch);
  }

  const joinSole = (a, b) => (a === EMPTY ? b : b === EMPTY ? a : a === b ? a : MANY);
  const subFile = new Int32Array(N).fill(EMPTY);
  for (let pi = 0; pi < postLen; pi++) {
    const i = postorder[pi];
    let acc = isFileInput(nodes[i]) ? i : EMPTY;
    for (let ch = firstChild[i]; ch !== EMPTY; ch = nextSibling[ch]) acc = joinSole(acc, subFile[ch]);
    subFile[i] = acc;
  }

  const labelsByForRoot = new Map();
  for (let ri = 0; ri < roots.length; ri++) {
    const root = roots[ri];
    const fMap = new Map();
    const lbls = root.querySelectorAll ? root.querySelectorAll("label") : [];
    for (let i = 0; i < lbls.length; i++) {
      const lIdx = nodeToId.get(lbls[i]);
      if (lIdx === undefined) continue;
      const f = lbls[i].htmlFor || lbls[i].getAttribute?.("for") || "";
      if (f) {
        let arr = fMap.get(f);
        if (!arr) {
          arr = [];
          fMap.set(f, arr);
        }
        arr.push(lIdx);
      }
    }
    labelsByForRoot.set(root, fMap);
  }

  const getByIdInSameRoot = (idx, refId) => {
    if (!refId) return null;
    const idMap = byIdByRoot.get(nodeRoot[idx]);
    if (idMap && idMap.has(refId)) return nodes[idMap.get(refId)];
    return (nodes[idx].getRootNode?.() || document).getElementById?.(refId) || null;
  };

  const hasVisibleAnchor = (idx) => {
    let cur = idx;
    for (let d = 0; cur !== EMPTY && d < 6; d += 1, cur = parentIdx[cur]) {
      const curEl = nodes[cur];
      if (d > 0) {
        if (["HTML", "BODY", "MAIN", "HEADER", "NAV", "FORM", "DIALOG"].includes(curEl.tagName) || curEl.getAttribute?.("role") === "dialog") {
          return false;
        }
        if (curEl.hidden === true) return false;
        const cs = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(curEl) : null;
        if (cs && (cs.display === "none" || cs.visibility === "hidden")) return false;
      }
      if (isVisible(curEl)) return true;
    }
    return false;
  };
  const visibleOnes = fileIds.filter(hasVisibleAnchor);
  const candIds = visibleOnes.length > 0 ? visibleOnes : fileIds;

  const getLabels = (idx) => {
    const el = nodes[idx];
    const out = [];
    const push = (val) => {
      const n = norm(val);
      if (n) out.push(n);
    };
    push(el.getAttribute?.("aria-label"));
    push(el.getAttribute?.("name"));
    push(el.id);
    push(el.getAttribute?.("accept"));
    if (el.labels) {
      for (const lbl of el.labels) push(lbl.innerText || lbl.textContent);
    }
    if (el.id) {
      const arr = labelsByForRoot.get(nodeRoot[idx])?.get(el.id);
      if (arr) {
        for (let ai = 0; ai < arr.length; ai++) push(nodes[arr[ai]].innerText || nodes[arr[ai]].textContent);
      }
    }
    const lb = el.getAttribute?.("aria-labelledby");
    if (lb) {
      const refTexts = [];
      for (const refId of String(lb).split(/\s+/).filter(Boolean)) {
        const refEl = getByIdInSameRoot(idx, refId);
        if (refEl) {
          const t = refEl.innerText || refEl.textContent;
          push(t);
          if (norm(t)) refTexts.push(norm(t));
        }
      }
      if (refTexts.length > 1) push(refTexts.join(" "));
    }
    if (closestLabel[idx] !== EMPTY) {
      const pLbl = nodes[closestLabel[idx]];
      push(pLbl.innerText || pLbl.textContent);
    }

    let prevAnc = idx;
    let anc = parentIdx[idx];
    for (let d = 0; anc !== EMPTY && d < 12; d += 1, prevAnc = anc, anc = parentIdx[anc]) {
      const ancEl = nodes[anc];
      if (STOP.has(ancEl.tagName) || ancEl.getAttribute?.("role") === "dialog") break;
      const sf = subFile[anc];
      if (sf === MANY) break;
      if (sf === idx) {
        const parts = [];
        for (let cIdx = firstChild[anc]; cIdx !== EMPTY; cIdx = nextSibling[cIdx]) {
          if (cIdx === prevAnc) continue;
          const ch = nodes[cIdx];
          const t = ch.innerText || ch.textContent;
          push(t);
          if (norm(t)) parts.push(norm(t));
        }
        if (parts.length > 1) push(parts.join(" "));
      }
    }
    return out;
  };

  let matched = [];
  if (!query) {
    matched = candIds.length === 1 || step?.allowMultiple ? candIds.map((id) => nodes[id]) : [];
  } else {
    const exact = [];
    const substr = [];
    for (const id of candIds) {
      const labels = getLabels(id);
      if (labels.some((l) => l === query)) exact.push(nodes[id]);
      else if (labels.some((l) => l.includes(query))) substr.push(nodes[id]);
    }
    matched = exact.length > 0 ? exact : substr;
  }

  if (matched.length === 0) {
    return { ok: false, reason: "upload_target_not_found", query: step?.query };
  }
  if (matched.length > 1 && !step?.allowMultiple) {
    return {
      ok: false,
      reason: "ambiguous_upload_target",
      count: matched.length,
      candidates: matched.slice(0, 6).map((el) => ({
        id: el.id || null,
        name: el.getAttribute?.("name") || null,
        accept: el.getAttribute?.("accept") || null,
      })),
    };
  }
  const index = Number.isInteger(step?.nth) && step.nth >= 0 ? Math.min(step.nth, matched.length - 1) : 0;
  const target = matched[index];
  if (target.disabled || target.matches?.(":disabled")) return { ok: false, reason: "upload_input_disabled" };
  if (step.stagedFiles?.length > 1 && !target.multiple) return { ok: false, reason: "upload_input_not_multiple" };
  // Pin the actual input in this frame before any asynchronous chunk transfers.
  const slots = (globalThis.__cuaUploadSlots ||= Object.create(null));
  const expire = () => {
    delete slots[uploadId];
    if (!Object.keys(slots).length) delete globalThis.__cuaUploadSlots;
  };
  const slot = { input: target, files: [], curChunks: [], bytes: 0, expire };
  slot.refresh = () => {
    clearTimeout(slot.timer);
    slot.timer = setTimeout(expire, 10 * 60 * 1000);
    slot.timer.unref?.();
  };
  slots[uploadId] = slot;
  slot.refresh();
  return {
    ok: true,
    multiple: Boolean(target.multiple),
    accept: target.getAttribute?.("accept") || "",
  };
}

function pageUploadSlotOp(op, uploadId, b64Chunk, meta) {
  const slot = globalThis.__cuaUploadSlots?.[uploadId];
  if (!slot) return { ok: op === "abort", reason: "upload_slot_missing" };
  if (op === "abort" || op === "commit") {
    clearTimeout(slot.timer);
    slot.expire();
  } else {
    slot.refresh();
  }
  if (op === "abort") return { ok: true };
  if (op === "chunk") {
    const bytes = typeof Uint8Array.fromBase64 === "function"
      ? Uint8Array.fromBase64(b64Chunk)
      : Uint8Array.from(atob(b64Chunk), (c) => c.charCodeAt(0));
    slot.curChunks.push(typeof Blob === "function" ? new Blob([bytes]) : bytes);
    slot.bytes += bytes.length;
    return { ok: true, chunkBytes: bytes.length };
  }
  if (op === "seal") {
    if (slot.bytes !== meta.size) return { ok: false, reason: "upload_size_mismatch" };
    const { fileName: name, mimeType: type = "application/octet-stream", lastModified = Date.now() } = meta;
    // curChunks is [] for an empty file. Seal it exactly once without a fetch.
    const file = typeof File === "function"
      ? new File(slot.curChunks, name, { type, lastModified })
      : { name, type, size: slot.bytes, lastModified, _chunks: slot.curChunks };
    slot.files.push(file);
    slot.curChunks = [];
    slot.bytes = 0;
    return { ok: true };
  }
  if (op !== "commit") return { ok: false, reason: `unknown_upload_op:${op}` };
  const input = slot.input;
  if (input.isConnected === false || input.type !== "file" || input.disabled) {
    return { ok: false, reason: "upload_input_detached" };
  }
  if (!input.multiple && slot.files.length > 1) return { ok: false, reason: "upload_input_not_multiple" };
  if (typeof DataTransfer === "function") {
    const transfer = new DataTransfer();
    for (const file of slot.files) transfer.items.add(file);
    const setter = window.HTMLInputElement &&
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "files")?.set;
    if (setter) setter.call(input, transfer.files);
    else input.files = transfer.files;
  } else {
    input.files = slot.files;
  }
  if (input.files?.length !== slot.files.length ||
      slot.files.some((f, idx) => input.files[idx].name !== f.name || input.files[idx].size !== f.size)) {
    return { ok: false, reason: "upload_assignment_failed" };
  }
  const evOpts = { bubbles: true, composed: true };
  input.dispatchEvent(new Event("input", evOpts));
  input.dispatchEvent(new Event("change", evOpts));
  return { ok: true, assignedCount: input.files.length };
}

async function uploadFiles(tabId, step) {
  const files = step.stagedFiles;
  if (!Array.isArray(files) || !files.length) return { ok: false, reason: "upload_file_missing_staged_files" };
  if (files.some((f) => !f?.ticket || !f.fileName || !Number.isSafeInteger(f.size) || f.size < 0)) {
    return { ok: false, reason: "invalid_staged_file" };
  }
  const cfg = await loadBridgeConfig();
  const uploadId = globalThis.crypto?.randomUUID?.() || `u-${Date.now()}-${Math.random()}`;
  const controller = new AbortController();
  let frameId = Number.isInteger(step.frameId) ? step.frameId : undefined;
  let slotMayExist = false;
  const resolveInFrame = async () => {
    slotMayExist = true;
    const result = await runInTab(tabId, pageResolveFileUploadTarget, [step, uploadId], 2500, frameId);
    if (result && !result.ok) slotMayExist = false;
    return result;
  };
  const slotOp = async (op, chunk, meta) => {
    const result = await runInTab(tabId, pageUploadSlotOp, [op, uploadId, chunk, meta], 15000, frameId);
    if (!result?.ok) throw new Error(result?.reason || `upload_${op}_failed`);
    return result;
  };
  const chunkSize = 4 * 1024 * 1024;
  const fetchChunk = async (file, offset) => {
    const length = Math.min(chunkSize, file.size - offset);
    const url = new URL(`http://${cfg.host}:${cfg.port}/api/staged-file`);
    url.search = new URLSearchParams({ ticket: file.ticket, offset, length }).toString();
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${cfg.token}` },
      cache: "no-store",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    });
    if (response.status === 401) bridgeConfigPromise = null;
    if (!response.ok) throw new Error(`staged_file_http_${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== length) throw new Error("staged_file_size_mismatch");
    return bytes;
  };
  try {
    let target = await resolveInFrame();
    if (target?.reason === "upload_target_not_found" && step.allFrames === true && frameId === undefined) {
      for (const frame of await runInAllFrames(tabId, () => true, [], 2000)) {
        if (!Number.isInteger(frame.frameId) || frame.frameId === 0) continue;
        frameId = frame.frameId;
        target = await resolveInFrame();
        if (target?.reason !== "upload_target_not_found") break;
      }
    }
    if (!target?.ok) return target || { ok: false, reason: "upload_target_not_found" };
    for (const file of files) {
      let offset = 0;
      let bytes = file.size ? await fetchChunk(file, 0) : null;
      while (bytes) {
        offset += bytes.length;
        const [next, written] = await Promise.all([
          offset < file.size ? fetchChunk(file, offset) : null,
          slotOp("chunk", uint8ToBase64(bytes), null),
        ]);
        if (written.chunkBytes !== bytes.length) throw new Error("upload_size_mismatch");
        bytes = next;
      }
      await slotOp("seal", null, file);
    }
    await slotOp("commit", null, null);
    slotMayExist = false;
    return { ok: true };
  } finally {
    controller.abort();
    if (slotMayExist) {
      await runInTab(tabId, pageUploadSlotOp, ["abort", uploadId], 2500, frameId).catch(() => {});
    }
  }
}

const BATCHABLE_ACTIONS = new Set([
  "click",
  "type",
  "press_key",
  "wait_text",
  "read_text",
  "read_fields",
  "sleep",
]);

function isBatchableMainFrameStep(s) {
  if (!s || !BATCHABLE_ACTIONS.has(s.action)) return false;
  if (s.allFrames === true) return false;
  if (Number.isInteger(s.frameId) && s.frameId !== 0) return false;
  if (s.requiresNativeUia === true) return false;
  if (s.action === "sleep") {
    const ms = Number.isInteger(s.ms) && s.ms >= 0 ? s.ms : 150;
    if (ms > 0) return false;
  }
  return true;
}

export async function pageExecBatch(req = {}) {
  const batchSteps = Array.isArray(req?.steps) ? req.steps : [];
  const stepLogs = [];
  const reads = {};
  let unloaded = false;
  const onPageHide = () => {
    unloaded = true;
  };
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", onPageHide, { once: true });
  }

  const sleepLocal = (ms) => new Promise((r) => setTimeout(r, ms));
  const yieldMacrotask = () =>
    new Promise((resolve) => {
      if (typeof MessageChannel === "function") {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          try {
            ch.port1.close();
          } catch {}
          resolve();
        };
        ch.port2.postMessage(0);
        return;
      }
      setTimeout(resolve, 0);
    });
  const normLower = (v) => String(v || "").replace(/\s+/g, " ").trim().toLowerCase();
  const normCase = (v) => String(v || "").replace(/\s+/g, " ").trim();
  const SKIP_ANCESTORS = new Set(["HTML", "BODY", "MAIN", "HEADER", "NAV"]);
  const GROUP_STOP_TAGS = new Set(["HTML", "BODY", "MAIN", "HEADER", "NAV", "FORM", "DIALOG"]);
  const ROLE_PREFER_SELECTORS = {
    Hyperlink: 'a, [role="link"]',
    Button: 'button, input[type="button"], input[type="submit"], [role="button"]',
    TabItem: '[role="tab"], [aria-selected], .tab-btn, .subtab',
    ListItem: '[role="listitem"], [role="option"], li, .course-card',
    MenuItem: '[role="menuitem"]',
    Combobox: '[role="combobox"], [aria-haspopup="listbox"], select',
    Option: '[role="option"], option, [role="menuitem"]',
  };

  const isFileInput = (el) =>
    Boolean(el && el.tagName === "INPUT" && String(el.type || "").toLowerCase() === "file");

  const isInputCtrl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const t = String(el.type || "").toLowerCase();
    if (el.tagName === "INPUT") return t !== "hidden" && t !== "file" && t !== "button" && t !== "submit";
    return el.tagName === "TEXTAREA" || el.getAttribute?.("contenteditable") === "true";
  };

  const isFieldCtrl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (isInputCtrl(el) || el.tagName === "SELECT") return true;
    const r = el.getAttribute?.("role");
    return r === "combobox" || el.getAttribute?.("aria-haspopup") === "listbox";
  };

  const isSpecificInteractive = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === "A" || tag === "BUTTON" || tag === "SELECT" || tag === "OPTION" || tag === "LABEL") return true;
    if (tag === "INPUT") {
      const t = String(el.type || "").toLowerCase();
      return t === "button" || t === "submit" || t === "file" || t === "checkbox" || t === "radio";
    }
    const r = el.getAttribute?.("role");
    if (
      r === "button" ||
      r === "tab" ||
      r === "menuitem" ||
      r === "combobox" ||
      r === "option" ||
      r === "radio" ||
      r === "switch" ||
      r === "checkbox" ||
      r === "link"
    ) {
      return true;
    }
    if (el.getAttribute?.("aria-haspopup") === "listbox") return true;
    return Boolean(el.getAttribute?.("data-identifier"));
  };

  const isInteractive = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (isSpecificInteractive(el)) return true;
    if (el.getAttribute?.("role") === "listitem") return true;
    if (el.getAttribute?.("tabindex") === "0") return true;
    if (el.getAttribute?.("onclick")) return true;
    return Boolean(el.matches?.(".course-card, .subtab, .tab-btn"));
  };

  const isLeafProbe = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const t = el.tagName;
    return (
      t === "SPAN" ||
      t === "DIV" ||
      t === "P" ||
      t === "SVG" ||
      t === "IMG" ||
      t === "I" ||
      t === "STRONG" ||
      t === "B" ||
      t === "EM" ||
      t === "H1" ||
      t === "H2" ||
      t === "H3" ||
      t === "H4" ||
      t === "LI"
    );
  };

  const isTabEl = (el) =>
    Boolean(
      el &&
        (el.getAttribute?.("role") === "tab" ||
          el.getAttribute?.("aria-selected") ||
          el.matches?.(".tab-btn, .subtab")),
    );

  const isWrapperEl = (el) =>
    Boolean(el && (el.getAttribute?.("role") === "listitem" || el.matches?.(".nav-entry, .course-card")));

  const buildDomIndex = () => {
    const visMemo = new WeakMap();
    const isClickVis = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (visMemo.has(el)) return visMemo.get(el);
      let res = true;
      const cs = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (cs && (cs.display === "none" || cs.visibility === "hidden" || (!isFileInput(el) && cs.opacity === "0"))) {
        res = false;
      } else if (isFileInput(el)) {
        res = true;
      } else if (el.tagName === "OPTION") {
        const parentSel = el.closest?.("select");
        res = Boolean(parentSel && !el.disabled && !parentSel.disabled && isClickVis(parentSel));
      } else if (typeof el.getBoundingClientRect === "function") {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) res = false;
      }
      visMemo.set(el, res);
      return res;
    };

    const boxMemo = new WeakMap();
    const isBoxVis = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (boxMemo.has(el)) return boxMemo.get(el);
      let res = true;
      const cs = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) res = false;
      else if (typeof el.getBoundingClientRect === "function") {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) res = false;
      }
      boxMemo.set(el, res);
      return res;
    };

    const roots = [document];
    const nodes = [];
    const nodeToId = new Map();
    const nodeRoot = [];
    const byIdByRoot = new Map();
    const addNode = (el, root) => {
      if (!el || el.nodeType !== 1 || nodeToId.has(el)) return -1;
      const id = nodes.length;
      nodes.push(el);
      nodeToId.set(el, id);
      nodeRoot.push(root);
      if (el.id) {
        let m = byIdByRoot.get(root);
        if (!m) {
          m = new Map();
          byIdByRoot.set(root, m);
        }
        if (!m.has(el.id)) m.set(el.id, id);
      }
      return id;
    };
    for (let ri = 0; ri < roots.length; ri++) {
      const root = roots[ri];
      const list = root.querySelectorAll ? root.querySelectorAll("*") : [];
      const rootStart = nodes.length;
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (el.shadowRoot && !roots.includes(el.shadowRoot)) roots.push(el.shadowRoot);
        addNode(el, root);
      }
      for (let k = rootStart; k < nodes.length; k++) {
        const chs = nodes[k].children;
        if (chs && chs.length) {
          for (let ci = 0; ci < chs.length; ci++) {
            const ch = chs[ci];
            if (ch && ch.shadowRoot && !roots.includes(ch.shadowRoot)) roots.push(ch.shadowRoot);
            addNode(ch, root);
          }
        }
      }
    }

    const N = nodes.length;
    const EMPTY = -1;
    const MANY = -2;
    const parentIdx = new Int32Array(N).fill(EMPTY);
    const firstChild = new Int32Array(N).fill(EMPTY);
    const lastChild = new Int32Array(N).fill(EMPTY);
    const nextSibling = new Int32Array(N).fill(EMPTY);
    const topIds = [];
    for (let i = 0; i < N; i++) {
      const el = nodes[i];
      let pId = EMPTY;
      if (el.parentElement && nodeToId.has(el.parentElement)) pId = nodeToId.get(el.parentElement);
      else if (nodeRoot[i] !== document && nodeRoot[i].host && nodeToId.has(nodeRoot[i].host)) {
        pId = nodeToId.get(nodeRoot[i].host);
      }
      parentIdx[i] = pId;
      if (pId >= 0) {
        if (firstChild[pId] === EMPTY) firstChild[pId] = i;
        else nextSibling[lastChild[pId]] = i;
        lastChild[pId] = i;
      } else topIds.push(i);
    }

    const postorder = new Int32Array(N);
    let postLen = 0;
    const ownerCombo = new Int32Array(N).fill(EMPTY);
    const closestLabel = new Int32Array(N).fill(EMPTY);
    const inListbox = new Uint8Array(N);
    const visited = new Uint8Array(N);
    const stk = [];
    for (let ti = topIds.length - 1; ti >= 0; ti--) stk.push(topIds[ti]);
    while (stk.length > 0) {
      const item = stk.pop();
      if (item < 0) {
        postorder[postLen++] = ~item;
        continue;
      }
      if (visited[item]) continue;
      visited[item] = 1;
      const pId = parentIdx[item];
      if (pId >= 0) {
        const pEl = nodes[pId];
        const pRole = pEl.getAttribute?.("role");
        const pHasList = pEl.getAttribute?.("aria-haspopup");
        ownerCombo[item] =
          ownerCombo[pId] !== EMPTY
            ? ownerCombo[pId]
            : (pRole === "combobox" || pHasList === "listbox") && isClickVis(pEl)
              ? pId
              : EMPTY;
        closestLabel[item] = pEl.tagName === "LABEL" ? pId : closestLabel[pId];
        inListbox[item] = inListbox[pId] || pRole === "listbox" || pRole === "option" ? 1 : 0;
      }
      stk.push(~item);
      for (let ch = firstChild[item]; ch !== EMPTY; ch = nextSibling[ch]) stk.push(ch);
    }

    const joinSole = (a, b) => (a === EMPTY ? b : b === EMPTY ? a : a === b ? a : MANY);
    const subField = new Int32Array(N).fill(EMPTY);
    const subInput = new Int32Array(N).fill(EMPTY);
    const subFile = new Int32Array(N).fill(EMPTY);
    const svgDirect = new Int32Array(N).fill(EMPTY);
    const selfFieldArr = new Int32Array(N).fill(EMPTY);
    const selfInputArr = new Int32Array(N).fill(EMPTY);
    for (let i = 0; i < N; i++) {
      const el = nodes[i];
      if (isFieldCtrl(el) && isClickVis(el)) selfFieldArr[i] = ownerCombo[i] !== EMPTY ? ownerCombo[i] : i;
      if (isInputCtrl(el) && isBoxVis(el)) selfInputArr[i] = i;
    }

    for (let pi = 0; pi < postLen; pi++) {
      const i = postorder[pi];
      let fAcc = selfFieldArr[i];
      let iAcc = selfInputArr[i];
      let fiAcc = isFileInput(nodes[i]) ? i : EMPTY;
      let sDirect = (nodes[i].localName === "svg" || nodes[i].tagName === "SVG") ? i : EMPTY;
      for (let ch = firstChild[i]; ch !== EMPTY; ch = nextSibling[ch]) {
        fAcc = joinSole(fAcc, subField[ch]);
        iAcc = joinSole(iAcc, subInput[ch]);
        fiAcc = joinSole(fiAcc, subFile[ch]);
        if (sDirect === EMPTY) {
          sDirect = (nodes[ch].localName === "svg" || nodes[ch].tagName === "SVG") ? ch : svgDirect[ch];
        }
      }
      subField[i] = fAcc;
      subInput[i] = iAcc;
      subFile[i] = fiAcc;
      svgDirect[i] = sDirect;
    }

    const labelsByForRoot = new Map();
    for (let ri = 0; ri < roots.length; ri++) {
      const root = roots[ri];
      const fMap = new Map();
      const lbls = root.querySelectorAll ? root.querySelectorAll("label") : [];
      for (let i = 0; i < lbls.length; i++) {
        const lIdx = nodeToId.get(lbls[i]);
        if (lIdx === undefined) continue;
        const f = lbls[i].htmlFor || lbls[i].getAttribute?.("for") || "";
        if (f) {
          let arr = fMap.get(f);
          if (!arr) {
            arr = [];
            fMap.set(f, arr);
          }
          arr.push(lIdx);
        }
      }
      labelsByForRoot.set(root, fMap);
    }

    const getByIdInSameRoot = (idx, refId) => {
      if (!refId) return null;
      const idMap = byIdByRoot.get(nodeRoot[idx]);
      if (idMap && idMap.has(refId)) return nodes[idMap.get(refId)];
      return (nodes[idx].getRootNode?.() || document).getElementById?.(refId) || null;
    };

    const pointsToFileInput = (idx) => {
      if (idx === undefined || idx < 0 || idx >= N) return false;
      const el = nodes[idx];
      if (isFileInput(el)) return true;
      if (el.tagName === "LABEL") {
        if (isFileInput(el.control)) return true;
        const f = el.htmlFor || el.getAttribute?.("for");
        if (f && isFileInput(getByIdInSameRoot(idx, f))) return true;
        if (subFile[idx] !== EMPTY) return true;
      }
      if (
        subFile[idx] !== EMPTY &&
        el.matches?.('button, [role="button"], .upload-btn, .file-trigger, [role="listitem"], .nav-entry')
      ) {
        return true;
      }
      return false;
    };

    return {
      EMPTY,
      MANY,
      roots,
      nodes,
      N,
      nodeToId,
      nodeRoot,
      parentIdx,
      firstChild,
      nextSibling,
      ownerCombo,
      closestLabel,
      inListbox,
      subField,
      subInput,
      subFile,
      svgDirect,
      labelsByForRoot,
      getByIdInSameRoot,
      pointsToFileInput,
      isClickVis,
      isBoxVis,
      matchCache: new Map(),
    };
  };

  const readTextFromDoc = (maxChars, includeAria = false, patternSource = null) => {
    const roots = [document];
    for (const root of roots) {
      for (const el of root.querySelectorAll?.("*") || []) {
        if (el.shadowRoot) roots.push(el.shadowRoot);
      }
    }
    const parts = [String(document.body?.innerText || "")];
    for (const root of roots.slice(1)) {
      if (
        root.host?.checkVisibility &&
        !root.host.checkVisibility() &&
        typeof window !== "undefined" &&
        window.getComputedStyle?.(root.host).display !== "contents"
      ) {
        continue;
      }
      for (const child of root.childNodes || root.children || []) {
        if (child.nodeType === 8 || ["STYLE", "SCRIPT", "TEMPLATE"].includes(child.tagName)) continue;
        if (
          child.checkVisibility &&
          !child.checkVisibility() &&
          typeof window !== "undefined" &&
          window.getComputedStyle?.(child).display !== "contents"
        ) {
          continue;
        }
        const value = child.nodeType === 3 ? child.textContent?.trim() : child.innerText;
        if (value && !parts[0].includes(value)) parts.push(value);
      }
    }
    const raw = parts.join("\n");
    if (patternSource !== null) {
      try {
        return new RegExp(patternSource, "i").test(raw);
      } catch {
        return raw.toLowerCase().includes(patternSource.toLowerCase());
      }
    }
    const cleaned = raw
      .replace(/\r\n/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (includeAria === true && typeof document.querySelectorAll === "function") {
      const ariaItems = [];
      const seen = new Set();
      for (const el of roots.flatMap((root) => Array.from(root.querySelectorAll('[aria-label*="@"]')))) {
        const lbl = String(el?.getAttribute?.("aria-label") || "").replace(/\s+/g, " ").trim();
        if (lbl && !seen.has(lbl)) {
          seen.add(lbl);
          ariaItems.push(`[aria: ${lbl}]`);
          if (ariaItems.length >= 3) break;
        }
      }
      if (ariaItems.length > 0) {
        return `${ariaItems.join("\n")}\n${cleaned}`.trim().slice(0, maxChars);
      }
    }
    return cleaned.slice(0, maxChars);
  };

  let idxObj = null;
  const ensureIdx = () => (idxObj ||= buildDomIndex());

  const runClick = (step) => {
    const query = normLower(step?.query ?? step?.text ?? step?.name ?? "");
    if (!query) return { ok: false, reason: "missing_click_query" };
    const d = ensureIdx();
    const {
      EMPTY,
      MANY,
      nodes,
      N,
      nodeToId,
      nodeRoot,
      parentIdx,
      firstChild,
      nextSibling,
      ownerCombo,
      closestLabel,
      inListbox,
      subField,
      svgDirect,
      labelsByForRoot,
      getByIdInSameRoot,
      pointsToFileInput,
      isClickVis,
      matchCache,
    } = d;

    const getMatchStrings = (idx) => {
      if (matchCache.has(idx)) return matchCache.get(idx);
      const el = nodes[idx];
      const out = [];
      const push = (val) => {
        const n = normLower(val);
        if (n) out.push(n);
      };
      push(el.getAttribute?.("aria-label"));
      push(el.innerText);
      push(el.textContent);
      push(el.getAttribute?.("title"));
      push(el.getAttribute?.("placeholder"));
      if (el.tagName === "INPUT" && (el.type === "button" || el.type === "submit")) push(el.value);
      push(el.id);
      push(el.getAttribute?.("data-identifier"));
      push(el.getAttribute?.("data-email"));
      const labelledBy = el.getAttribute?.("aria-labelledby");
      if (labelledBy) {
        const refTexts = [];
        for (const refId of String(labelledBy).split(/\s+/).filter(Boolean)) {
          const refEl = getByIdInSameRoot(idx, refId);
          if (refEl) {
            const t = refEl.innerText || refEl.textContent;
            push(t);
            if (normLower(t)) refTexts.push(normLower(t));
          }
        }
        if (refTexts.length > 1) push(refTexts.join(" "));
      }
      if (el.labels) {
        for (const lbl of el.labels) push(lbl.innerText || lbl.textContent);
      }
      if (el.id) {
        const arr = labelsByForRoot.get(nodeRoot[idx])?.get(el.id);
        if (arr) {
          for (let ai = 0; ai < arr.length; ai++) push(nodes[arr[ai]].innerText || nodes[arr[ai]].textContent);
        }
      }
      if (closestLabel[idx] !== EMPTY) {
        const pLbl = nodes[closestLabel[idx]];
        push(pLbl.innerText || pLbl.textContent);
      }
      if (isFieldCtrl(el) && isClickVis(el)) {
        const myCanon = ownerCombo[idx] !== EMPTY ? ownerCombo[idx] : idx;
        let prevAnc = idx;
        let anc = parentIdx[idx];
        for (let dp = 0; anc !== EMPTY && dp < 4; dp += 1, prevAnc = anc, anc = parentIdx[anc]) {
          const ancEl = nodes[anc];
          if (GROUP_STOP_TAGS.has(ancEl.tagName) || ancEl.getAttribute?.("role") === "dialog") break;
          const sf = subField[anc];
          if (sf === MANY) break;
          if (sf === myCanon) {
            const blockTexts = [];
            const walk = (nIdx, blockIdx) => {
              if (nIdx === idx || inListbox[nIdx]) return;
              const node = nodes[nIdx];
              let nonPathCount = 0;
              for (let c = firstChild[nIdx]; c !== EMPTY; c = nextSibling[c]) {
                if (c !== blockIdx) nonPathCount++;
              }
              if (nonPathCount === 0) {
                const t = normLower(node.innerText || node.textContent);
                if (t && t !== "清除" && t !== "clear") {
                  push(t);
                  blockTexts.push(t);
                }
                return;
              }
              for (let c = firstChild[nIdx]; c !== EMPTY; c = nextSibling[c]) {
                if (c !== blockIdx) walk(c, EMPTY);
              }
              const nodeT = normLower(node.innerText || node.textContent);
              if (nodeT && nIdx !== blockIdx) push(nodeT);
            };
            for (let c = firstChild[anc]; c !== EMPTY; c = nextSibling[c]) {
              if (c !== prevAnc) walk(c, EMPTY);
            }
            if (blockTexts.length > 0) push(blockTexts.join(" "));
            break;
          }
        }
      }
      const sIdx = el.tagName === "SVG" ? idx : svgDirect[idx];
      if (sIdx !== EMPTY) {
        const svg = nodes[sIdx];
        push(svg.getAttribute?.("aria-label"));
        const svgTitle = svg.querySelector?.("title");
        if (svgTitle) push(svgTitle.textContent);
      }
      matchCache.set(idx, out);
      return out;
    };

    const classifyIdx = (idx) => {
      const strs = getMatchStrings(idx);
      let hasSubstr = false;
      for (let i = 0; i < strs.length; i++) {
        if (strs[i] === query) return "exact";
        if (strs[i].includes(query)) hasSubstr = true;
      }
      return hasSubstr ? "substr" : null;
    };

    const exactIds = [];
    const substrIds = [];
    const seenExact = new Set();
    const seenSubstr = new Set();
    const recordIdx = (idx, tier) => {
      if (idx < 0 || !isClickVis(nodes[idx]) || SKIP_ANCESTORS.has(nodes[idx].tagName)) return;
      if (tier === "exact") {
        if (!seenExact.has(idx)) {
          seenExact.add(idx);
          exactIds.push(idx);
        }
      } else if (tier === "substr") {
        if (!seenSubstr.has(idx)) {
          seenSubstr.add(idx);
          substrIds.push(idx);
        }
      }
    };

    for (let i = 0; i < N; i++) {
      const el = nodes[i];
      if (SKIP_ANCESTORS.has(el.tagName)) continue;
      if (isInteractive(el)) {
        if (isClickVis(el)) {
          const tier = classifyIdx(i);
          if (tier) recordIdx(i, tier);
        }
      } else if (isLeafProbe(el)) {
        const leafTier = classifyIdx(i);
        if (leafTier && isClickVis(el)) {
          let cur = parentIdx[i];
          let interactiveAnc = EMPTY;
          while (cur !== EMPTY && !SKIP_ANCESTORS.has(nodes[cur].tagName)) {
            if (isInteractive(nodes[cur])) {
              interactiveAnc = cur;
              break;
            }
            cur = parentIdx[cur];
          }
          if (interactiveAnc !== EMPTY) {
            const ancTier = classifyIdx(interactiveAnc);
            recordIdx(interactiveAnc, leafTier === "exact" || ancTier === "exact" ? "exact" : "substr");
          }
        }
      }
    }

    if (exactIds.length === 0 && substrIds.length === 0) {
      for (let i = 0; i < N; i++) {
        const el = nodes[i];
        if (el.tagName !== "LI" && el.tagName !== "DIV" && el.tagName !== "SPAN") continue;
        if (SKIP_ANCESTORS.has(el.tagName)) continue;
        const cs = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
        if (!cs || cs.cursor !== "pointer") continue;
        if (!isClickVis(el)) continue;
        const tier = classifyIdx(i);
        if (tier) recordIdx(i, tier);
      }
      const prunePtr = (list) => {
        if (list.length <= 1) return list;
        const set = new Set(list);
        const pruned = new Set();
        for (const id of list) {
          let p = parentIdx[id];
          while (p !== EMPTY) {
            if (set.has(p)) pruned.add(p);
            p = parentIdx[p];
          }
        }
        return list.filter((id) => !pruned.has(id));
      };
      const pE = prunePtr(exactIds);
      exactIds.length = 0;
      exactIds.push(...pE);
      const pS = prunePtr(substrIds);
      substrIds.length = 0;
      substrIds.push(...pS);
    }

    let candIds = exactIds.length > 0 ? exactIds : substrIds;
    if (candIds.length > 1) {
      const candSet = new Set(candIds);
      const prunedOuter = new Set();
      for (let ci = 0; ci < candIds.length; ci++) {
        const innerIdx = candIds[ci];
        const innerEl = nodes[innerIdx];
        const innerSpec = isSpecificInteractive(innerEl);
        let anc = parentIdx[innerIdx];
        while (anc !== EMPTY) {
          if (candSet.has(anc)) {
            const outerEl = nodes[anc];
            if (
              (outerEl.tagName === "SELECT" && innerEl.tagName === "OPTION") ||
              (outerEl.tagName === "LABEL" && (innerEl.tagName === "OPTION" || innerEl.tagName === "SELECT")) ||
              isWrapperEl(outerEl) ||
              (innerSpec && !isSpecificInteractive(outerEl))
            ) {
              prunedOuter.add(anc);
            }
          }
          anc = parentIdx[anc];
        }
      }
      if (prunedOuter.size > 0) {
        candIds = candIds.filter((id) => !prunedOuter.has(id));
      }
    }

    // Collapse paired <label for=id> + its associated control (same control in HTML semantics)
    if (candIds.length > 1) {
      const candSet = new Set(candIds);
      const dropLabels = new Set();
      for (let ci = 0; ci < candIds.length; ci++) {
        const lid = candIds[ci];
        const el = nodes[lid];
        if (el.tagName !== "LABEL") continue;
        let ctrlIdx = el.control ? nodeToId.get(el.control) : undefined;
        if (ctrlIdx === undefined) {
          const f = el.htmlFor || el.getAttribute?.("for");
          if (f) {
            const ctrlEl = getByIdInSameRoot(lid, f);
            if (ctrlEl) ctrlIdx = nodeToId.get(ctrlEl);
          }
        }
        if (ctrlIdx !== undefined && candSet.has(ctrlIdx)) {
          dropLabels.add(lid);
        }
      }
      if (dropLabels.size > 0) candIds = candIds.filter((id) => !dropLabels.has(id));
    }

    let cands = candIds.map((id) => nodes[id]);
    if (cands.length > 1) {
      const seenSplitLinks = new Map();
      const collapsed = [];
      for (const el of cands) {
        const wrapper = el.closest?.('[role="listitem"], .nav-entry');
        const href = el.tagName === "A" ? el.getAttribute?.("href") : null;
        if (wrapper && href) {
          const existingIdx = seenSplitLinks.get(href);
          if (existingIdx !== undefined) {
            const prevEl = collapsed[existingIdx];
            if (prevEl.closest?.('[role="listitem"], .nav-entry') === wrapper) {
              const prevHasText = normLower(prevEl.innerText || prevEl.textContent).length > 0;
              const curHasText = normLower(el.innerText || el.textContent).length > 0;
              if (!prevHasText && curHasText) collapsed[existingIdx] = el;
              continue;
            }
          }
          seenSplitLinks.set(href, collapsed.length);
        }
        collapsed.push(el);
      }
      cands = collapsed;
    }

    if (step?.preferTab && cands.length > 1) {
      const tabCands = cands.filter(isTabEl);
      if (tabCands.length > 0) cands = tabCands;
    }
    if (step?.rolePrefer && cands.length > 1) {
      const roleSel = ROLE_PREFER_SELECTORS[step.rolePrefer];
      if (roleSel) {
        const roleCands = cands.filter((el) => el.matches?.(roleSel) || Boolean(el.querySelector?.(roleSel)));
        if (roleCands.length > 0) cands = roleCands;
      }
    }
    if (cands.length === 0) return { ok: false, reason: "click_target_not_found", query: step?.query };
    if (cands.length > 1 && !step?.allowMultiple) {
      return {
        ok: false,
        reason: "ambiguous_click_target",
        count: cands.length,
        candidates: cands.slice(0, 8).map((el) => ({
          tag: el.tagName || null,
          role: el.getAttribute?.("role") || null,
          text: normLower(el.innerText || el.textContent || el.getAttribute?.("aria-label") || "").slice(0, 60),
          href: el.getAttribute?.("href") || null,
        })),
      };
    }

    const index = Number.isInteger(step?.nth) && step.nth >= 0 ? Math.min(step.nth, cands.length - 1) : 0;
    let target = cands[index];
    let targetIdx = nodeToId.get(target);
    if (
      target.matches?.('[role="listitem"], .nav-entry') &&
      !target.getAttribute?.("href") &&
      !target.getAttribute?.("onclick")
    ) {
      const innerLinks = Array.from(
        target.querySelectorAll?.('a[href], button, [role="button"], [role="tab"]') || [],
      ).filter(isClickVis);
      if (innerLinks.length > 0) {
        const matchingLink = innerLinks.find((lnk) => {
          const lid = nodeToId.get(lnk);
          return lid !== undefined && classifyIdx(lid) !== null;
        });
        target =
          matchingLink || innerLinks.find((lnk) => lnk.tagName === "A" && lnk.getAttribute("href")) || innerLinks[0];
        targetIdx = nodeToId.get(target) ?? targetIdx;
      }
    }

    if (pointsToFileInput(targetIdx)) {
      return { ok: false, fallbackToUia: true, reason: "file_dialog_requires_uia" };
    }
    if (target.disabled || target.matches?.(":disabled") || target.getAttribute?.("aria-disabled") === "true") {
      return { ok: false, reason: "click_target_disabled" };
    }
    if (step.__cuaAttempt) {
      const { id, deadline } = step.__cuaAttempt;
      if (Date.now() >= deadline) return { ok: false, reason: "execute_script_timeout" };
      const receipts = (globalThis.__cuaMutationReceipts ||= new Map());
      if (receipts.has(id)) {
        return { ok: true, skippedReplay: true, mayNavigate: false, tagName: target.tagName };
      }
      if (receipts.size >= 32) {
        for (const [key, expiry] of receipts) if (expiry < Date.now()) receipts.delete(key);
      }
      receipts.set(id, deadline + 15000);
    }

    const role = target.getAttribute?.("role");
    const type = String(target.type || target.getAttribute?.("type") || "").toLowerCase();
    const isLocalControl =
      target.tagName === "OPTION" ||
      (target.tagName === "INPUT" && (type === "checkbox" || type === "radio")) ||
      ["option", "checkbox", "radio", "tab", "combobox", "switch"].includes(role);
    const mayNavigate =
      !isLocalControl ||
      type === "submit" ||
      target.hasAttribute?.("href") === true ||
      Boolean(target.getAttribute?.("href") || target.closest?.("a[href]"));

    if (target.tagName === "OPTION") {
      const parentSelect = target.closest?.("select");
      if (parentSelect) {
        const prevSelected = Boolean(target.selected);
        const prevVal = parentSelect.value;
        parentSelect.focus?.({ preventScroll: true });
        target.selected = true;
        if (target.value !== undefined) {
          const selProto = window.HTMLSelectElement?.prototype;
          const selDesc = selProto ? Object.getOwnPropertyDescriptor(selProto, "value") : null;
          if (selDesc && typeof selDesc.set === "function") selDesc.set.call(parentSelect, target.value);
          else parentSelect.value = target.value;
        }
        if (!prevSelected || prevVal !== parentSelect.value) {
          parentSelect.dispatchEvent(new Event("input", { bubbles: true }));
          parentSelect.dispatchEvent(new Event("change", { bubbles: true }));
        }
        return {
          ok: true,
          tagName: target.tagName,
          mayNavigate,
          text: normLower(target.innerText || target.textContent || target.value || "").slice(0, 80),
        };
      }
    }

    target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    target.focus?.({ preventScroll: true });
    const rect =
      typeof target.getBoundingClientRect === "function"
        ? target.getBoundingClientRect()
        : { left: 0, top: 0, width: 10, height: 10 };
    const mouseInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      view: typeof window !== "undefined" ? window : undefined,
    };
    if (typeof PointerEvent === "function") {
      target.dispatchEvent(
        new PointerEvent("pointerdown", { ...mouseInit, pointerId: 1, pointerType: "mouse", isPrimary: true }),
      );
    }
    if (typeof MouseEvent === "function") target.dispatchEvent(new MouseEvent("mousedown", mouseInit));
    if (typeof PointerEvent === "function") {
      target.dispatchEvent(
        new PointerEvent("pointerup", { ...mouseInit, pointerId: 1, pointerType: "mouse", isPrimary: true }),
      );
    }
    if (typeof MouseEvent === "function") target.dispatchEvent(new MouseEvent("mouseup", mouseInit));
    const anchor = target.tagName === "A" ? target : target.closest?.("a[href]") || null;
    const rawHref = String(anchor?.getAttribute?.("href") || "").trim();
    const isRealDocLink = Boolean(
      anchor &&
        rawHref &&
        !rawHref.startsWith("#") &&
        !/^javascript:/i.test(rawHref) &&
        anchor.target !== "_blank",
    );
    const submitter = target.closest?.('button, input[type="submit"], input[type="image"]') || target;
    const subType = String(submitter.type || submitter.getAttribute?.("type") || "").toLowerCase();
    const isSubmitBtn =
      (submitter.tagName === "BUTTON" && (!subType || subType === "submit")) ||
      (submitter.tagName === "INPUT" && (subType === "submit" || subType === "image"));
    const form = isSubmitBtn ? submitter.form || submitter.closest?.("form") || null : null;
    let linkPrevented = false;
    let formSubmitTriggered = false;
    let formPrevented = false;
    const onLinkClick = (ev) => {
      if (ev?.defaultPrevented) linkPrevented = true;
    };
    const onFormSubmit = (ev) => {
      formSubmitTriggered = true;
      if (ev?.defaultPrevented) formPrevented = true;
    };
    const docObj = typeof document !== "undefined" ? document : null;
    if (isRealDocLink) {
      anchor.addEventListener?.("click", onLinkClick);
      if (docObj && docObj !== anchor) docObj.addEventListener?.("click", onLinkClick);
    }
    if (form) {
      form.addEventListener?.("submit", onFormSubmit);
      if (docObj && docObj !== form) docObj.addEventListener?.("submit", onFormSubmit);
    }
    try {
      target.click();
    } finally {
      if (isRealDocLink) {
        anchor.removeEventListener?.("click", onLinkClick);
        if (docObj && docObj !== anchor) docObj.removeEventListener?.("click", onLinkClick);
      }
      if (form) {
        form.removeEventListener?.("submit", onFormSubmit);
        if (docObj && docObj !== form) docObj.removeEventListener?.("submit", onFormSubmit);
      }
    }
    const triggeredDocNav = Boolean(
      (isRealDocLink && !linkPrevented) || (form && formSubmitTriggered && !formPrevented),
    );
    return {
      ok: true,
      tagName: target.tagName,
      mayNavigate,
      triggeredDocNav,
      text: normLower(target.innerText || target.textContent || "").slice(0, 80),
    };
  };

  const runType = (step) => {
    const query = normLower(step?.query ?? step?.target ?? step?.field ?? step?.placeholder ?? "");
    const textVal = String(step?.text ?? "");
    const d = ensureIdx();
    const {
      EMPTY,
      MANY,
      nodes,
      N,
      nodeRoot,
      parentIdx,
      firstChild,
      nextSibling,
      isBoxVis,
      closestLabel,
      subInput,
      labelsByForRoot,
      getByIdInSameRoot,
    } = d;

    const candidateIds = [];
    for (let i = 0; i < N; i++) {
      if (isInputCtrl(nodes[i]) && isBoxVis(nodes[i])) candidateIds.push(i);
    }
    const getFieldLabels = (idx) => {
      const el = nodes[idx];
      const out = [];
      const push = (val) => {
        const n = normLower(val);
        if (n) out.push(n);
      };
      push(el.getAttribute?.("placeholder"));
      push(el.getAttribute?.("aria-label"));
      push(el.getAttribute?.("name"));
      push(el.id);
      if (el.labels) for (const lbl of el.labels) push(lbl.innerText || lbl.textContent);
      if (el.id) {
        const arr = labelsByForRoot.get(nodeRoot[idx])?.get(el.id);
        if (arr) {
          for (let ai = 0; ai < arr.length; ai++) push(nodes[arr[ai]].innerText || nodes[arr[ai]].textContent);
        }
      }
      const labelledBy = el.getAttribute?.("aria-labelledby");
      if (labelledBy) {
        const refTexts = [];
        for (const refId of String(labelledBy).split(/\s+/).filter(Boolean)) {
          const refEl = getByIdInSameRoot(idx, refId);
          if (refEl) {
            const t = refEl.innerText || refEl.textContent;
            push(t);
            if (normLower(t)) refTexts.push(normLower(t));
          }
        }
        if (refTexts.length > 1) push(refTexts.join(" "));
      }
      if (closestLabel[idx] !== EMPTY) {
        const pLbl = nodes[closestLabel[idx]];
        push(pLbl.innerText || pLbl.textContent);
      }
      let prevAnc = idx;
      let anc = parentIdx[idx];
      for (let dp = 0; anc !== EMPTY && dp < 10; dp += 1, prevAnc = anc, anc = parentIdx[anc]) {
        const ancEl = nodes[anc];
        if (GROUP_STOP_TAGS.has(ancEl.tagName) || ancEl.getAttribute?.("role") === "dialog") break;
        const si = subInput[anc];
        if (si === MANY) break;
        if (si === idx) {
          const beforeLen = out.length;
          for (let cIdx = firstChild[anc]; cIdx !== EMPTY; cIdx = nextSibling[cIdx]) {
            if (cIdx === prevAnc) continue;
            const ch = nodes[cIdx];
            if (ch.getAttribute?.("role") === "listbox") continue;
            push(ch.innerText || ch.textContent);
          }
          if (out.length > beforeLen) break;
        }
      }
      return out;
    };

    let target = null;
    if (!query) {
      if (candidateIds.length === 1 || step?.allowFirst) {
        target = candidateIds.length > 0 ? nodes[candidateIds[0]] : null;
      }
    } else {
      const exact = [];
      const substr = [];
      for (let ci = 0; ci < candidateIds.length; ci++) {
        const id = candidateIds[ci];
        const labels = getFieldLabels(id);
        if (labels.some((l) => l === query)) exact.push(nodes[id]);
        else if (labels.some((l) => l.includes(query))) substr.push(nodes[id]);
      }
      const matched = exact.length > 0 ? exact : substr;
      if (matched.length > 1 && !step?.allowMultiple) {
        return { ok: false, reason: "ambiguous_type_target", count: matched.length };
      }
      target = matched[step?.nth || 0] || null;
    }
    if (!target) return { ok: false, reason: "type_target_not_found", query: step?.query };
    if (target.disabled || target.readOnly || target.matches?.(":disabled")) {
      return { ok: false, reason: "type_target_not_editable" };
    }
    if (step.__cuaAttempt) {
      const { id, deadline } = step.__cuaAttempt;
      if (Date.now() >= deadline) return { ok: false, reason: "execute_script_timeout" };
      const receipts = (globalThis.__cuaMutationReceipts ||= new Map());
      if (receipts.has(id)) {
        return { ok: true, skippedReplay: true, tagName: target.tagName };
      }
      if (receipts.size >= 32) {
        for (const [key, expiry] of receipts) if (expiry < Date.now()) receipts.delete(key);
      }
      receipts.set(id, deadline + 15000);
    }

    target.focus?.({ preventScroll: true });
    if (target.tagName !== "INPUT" && target.tagName !== "TEXTAREA") {
      target.textContent = textVal;
    } else {
      const proto =
        target.tagName === "TEXTAREA" ? window.HTMLTextAreaElement?.prototype : window.HTMLInputElement?.prototype;
      const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
      if (descriptor && typeof descriptor.set === "function") descriptor.set.call(target, textVal);
      else target.value = textVal;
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
      target.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    }
    target.dispatchEvent(new Event("change", { bubbles: true, composed: true }));

    let triggeredDocNav = false;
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
      const enterForm = target.form || target.closest?.("form") || null;
      if (notCanceled && enterForm) {
        let submitTriggered = false;
        let submitPrevented = false;
        const onEnterSubmit = (ev) => {
          submitTriggered = true;
          if (ev?.defaultPrevented) submitPrevented = true;
        };
        const docObj = typeof document !== "undefined" ? document : null;
        enterForm.addEventListener?.("submit", onEnterSubmit);
        if (docObj && docObj !== enterForm) docObj.addEventListener?.("submit", onEnterSubmit);
        try {
          if (typeof enterForm.requestSubmit === "function") {
            enterForm.requestSubmit();
            triggeredDocNav = submitTriggered && !submitPrevented;
          } else if (typeof enterForm.submit === "function") {
            enterForm.submit();
            triggeredDocNav = true;
          }
        } finally {
          enterForm.removeEventListener?.("submit", onEnterSubmit);
          if (docObj && docObj !== enterForm) docObj.removeEventListener?.("submit", onEnterSubmit);
        }
      }
    }
    return { ok: true, tagName: target.tagName, triggeredDocNav };
  };

  const runPressKey = (step) => {
    const rawKey = String(step?.key || "Enter");
    const isEnter = rawKey === "Enter" || rawKey.toLowerCase() === "return";
    const isSpace = rawKey === " " || rawKey.toLowerCase() === "space";
    const key = isEnter ? "Enter" : rawKey;
    const code = isEnter ? "Enter" : rawKey.length === 1 ? `Key${rawKey.toUpperCase()}` : rawKey;
    const keyCode = isEnter ? 13 : isSpace ? 32 : rawKey.length === 1 ? rawKey.toUpperCase().charCodeAt(0) : 0;
    let active = document.activeElement || document.body;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (!active) return { ok: false, reason: "no_active_element" };
    if (step.__cuaAttempt) {
      const { id, deadline } = step.__cuaAttempt;
      if (Date.now() >= deadline) return { ok: false, reason: "execute_script_timeout" };
      const receipts = (globalThis.__cuaMutationReceipts ||= new Map());
      if (receipts.has(id)) return { ok: true, skippedReplay: true, key };
      if (receipts.size >= 32) {
        for (const [k, expiry] of receipts) if (expiry < Date.now()) receipts.delete(k);
      }
      receipts.set(id, deadline + 15000);
    }
    const anchor = active.tagName === "A" ? active : active.closest?.("a[href]") || null;
    const rawHref = String(anchor?.getAttribute?.("href") || "").trim();
    const isRealDocLink = Boolean(
      anchor &&
        rawHref &&
        !rawHref.startsWith("#") &&
        !/^javascript:/i.test(rawHref) &&
        anchor.target !== "_blank",
    );
    const activeType = String(active.type || active.getAttribute?.("type") || "").toLowerCase();
    const isSubmitBtn =
      (active.tagName === "BUTTON" && (!activeType || activeType === "submit")) ||
      (active.tagName === "INPUT" && (activeType === "submit" || activeType === "image"));
    const keyForm = active.form || active.closest?.("form") || null;
    let linkActivatedUnprevented = false;
    let submitTriggered = false;
    let submitPrevented = false;
    const onActiveClick = (ev) => {
      if (isRealDocLink && !ev?.defaultPrevented) linkActivatedUnprevented = true;
    };
    const onKeySubmit = (ev) => {
      submitTriggered = true;
      if (ev?.defaultPrevented) submitPrevented = true;
    };
    const docObj = typeof document !== "undefined" ? document : null;
    if (isRealDocLink && (isEnter || isSpace)) {
      anchor.addEventListener?.("click", onActiveClick);
      if (docObj && docObj !== anchor) docObj.addEventListener?.("click", onActiveClick);
    }
    if (keyForm && (isEnter || (isSpace && isSubmitBtn))) {
      keyForm.addEventListener?.("submit", onKeySubmit);
      if (docObj && docObj !== keyForm) docObj.addEventListener?.("submit", onKeySubmit);
    }
    let triggeredDocNav = false;
    try {
      const keyInit = { key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true };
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
      if (isEnter && notCanceled && keyForm) {
        if (typeof keyForm.requestSubmit === "function") {
          keyForm.requestSubmit();
          triggeredDocNav = submitTriggered && !submitPrevented;
        } else if (typeof keyForm.submit === "function") {
          keyForm.submit();
          triggeredDocNav = true;
        }
      } else {
        triggeredDocNav = Boolean(
          linkActivatedUnprevented || (keyForm && submitTriggered && !submitPrevented),
        );
      }
    } finally {
      if (isRealDocLink && (isEnter || isSpace)) {
        anchor.removeEventListener?.("click", onActiveClick);
        if (docObj && docObj !== anchor) docObj.removeEventListener?.("click", onActiveClick);
      }
      if (keyForm && (isEnter || (isSpace && isSubmitBtn))) {
        keyForm.removeEventListener?.("submit", onKeySubmit);
        if (docObj && docObj !== keyForm) docObj.removeEventListener?.("submit", onKeySubmit);
      }
    }
    return { ok: true, key, triggeredDocNav };
  };

  const runReadFields = () => {
    const d = ensureIdx();
    const {
      EMPTY,
      MANY,
      nodes,
      N,
      nodeToId,
      nodeRoot,
      parentIdx,
      firstChild,
      nextSibling,
      isClickVis,
      isBoxVis,
      ownerCombo,
      closestLabel,
      subField,
      subFile,
      labelsByForRoot,
      getByIdInSameRoot,
    } = d;
    const topFieldIds = [];
    const fileIds = [];
    for (let i = 0; i < N; i++) {
      const el = nodes[i];
      if (ownerCombo[i] === EMPTY && isFieldCtrl(el) && isClickVis(el)) topFieldIds.push(i);
      if (isFileInput(el)) fileIds.push(i);
    }
    const extractWrapLabelText = (lblEl, ctrlEl) => {
      if (!lblEl) return "";
      const walkLabel = (node) => {
        if (!node || node === ctrlEl || ctrlEl?.contains?.(node)) return "";
        if (node.nodeType === 3) return String(node.textContent || "");
        if (node.nodeType !== 1) return "";
        const roleAttr = node.getAttribute?.("role");
        if (node.tagName === "STYLE" || node.tagName === "SCRIPT" || roleAttr === "listbox") return "";
        if (node.childNodes && node.childNodes.length > 0) {
          let s = "";
          for (let ci = 0; ci < node.childNodes.length; ci++) s += " " + walkLabel(node.childNodes[ci]);
          return s;
        }
        const lblIdx = nodeToId.get(node);
        if (lblIdx !== undefined && firstChild[lblIdx] !== EMPTY) {
          let s = "";
          for (let cIdx = firstChild[lblIdx]; cIdx !== EMPTY; cIdx = nextSibling[cIdx]) s += " " + walkLabel(nodes[cIdx]);
          return s;
        }
        if (node.children && node.children.length > 0) {
          let s = "";
          for (let ci = 0; ci < node.children.length; ci++) s += " " + walkLabel(node.children[ci]);
          return s;
        }
        return String(node.innerText || node.textContent || "");
      };
      const walked = normCase(walkLabel(lblEl));
      if (walked) return walked;
      const ctrlTxt = normCase(ctrlEl?.innerText || ctrlEl?.textContent);
      const fullTxt = normCase(lblEl.innerText || lblEl.textContent);
      if (ctrlTxt && fullTxt && fullTxt !== ctrlTxt && fullTxt.includes(ctrlTxt)) {
        const stripped = normCase(fullTxt.replace(ctrlTxt, " "));
        if (stripped) return stripped;
      }
      return fullTxt === ctrlTxt ? "" : fullTxt;
    };
    const getDirectLabel = (el, elIdx, rootHint) => {
      if (!el) return "";
      const lb = el.getAttribute?.("aria-labelledby");
      if (lb) {
        const t = lb
          .split(/\s+/)
          .map((id) => {
            const ref =
              elIdx !== undefined
                ? getByIdInSameRoot(elIdx, id)
                : (el.getRootNode?.() || document).getElementById?.(id) || document.getElementById?.(id);
            return normCase(ref?.innerText || ref?.textContent);
          })
          .filter(Boolean)
          .join(" ");
        if (t) return t;
      }
      const aria = normCase(el.getAttribute?.("aria-label"));
      if (aria) return aria;
      if (el.labels && el.labels.length > 0) {
        const t = normCase(el.labels[0].innerText || el.labels[0].textContent);
        if (t) return t;
      }
      if (el.id) {
        const rt = elIdx !== undefined ? nodeRoot[elIdx] : (el.getRootNode?.() || rootHint || document);
        const arr = labelsByForRoot.get(rt)?.get(el.id);
        if (arr) {
          for (let ai = 0; ai < arr.length; ai++) {
            const t = normCase(nodes[arr[ai]].innerText || nodes[arr[ai]].textContent);
            if (t) return t;
          }
        }
      }
      return "";
    };
    const getLabel = (idx, innerInput = null) => {
      const el = nodes[idx];
      const direct = getDirectLabel(el, idx, nodeRoot[idx]);
      if (direct) return direct;
      const innerIdx = innerInput ? nodeToId.get(innerInput) : undefined;
      if (innerInput) {
        const innerDirect = getDirectLabel(innerInput, innerIdx, nodeRoot[idx]);
        if (innerDirect) return innerDirect;
      }
      const wrapIdx =
        closestLabel[idx] !== EMPTY
          ? closestLabel[idx]
          : innerIdx !== undefined && closestLabel[innerIdx] !== EMPTY
            ? closestLabel[innerIdx]
            : EMPTY;
      const wrapLblEl = wrapIdx !== EMPTY ? nodes[wrapIdx] : (el.closest?.("label") || innerInput?.closest?.("label"));
      if (wrapLblEl) {
        const wt = extractWrapLabelText(wrapLblEl, el);
        if (wt) return wt;
      }
      let prevAnc = idx;
      let anc = parentIdx[idx];
      for (let dp = 0; anc !== EMPTY && dp < 10; dp += 1, prevAnc = anc, anc = parentIdx[anc]) {
        const ancEl = nodes[anc];
        if (GROUP_STOP_TAGS.has(ancEl.tagName) || ancEl.getAttribute?.("role") === "dialog") break;
        const sf = subField[anc];
        if (sf === MANY) break;
        if (sf === idx) {
          const parts = [];
          for (let cIdx = firstChild[anc]; cIdx !== EMPTY; cIdx = nextSibling[cIdx]) {
            if (cIdx === prevAnc) continue;
            const ch = nodes[cIdx];
            if (ch.getAttribute?.("role") === "listbox") continue;
            const t = normCase(ch.innerText || ch.textContent);
            if (t && t !== "清除" && t !== "clear") parts.push(t);
          }
          if (parts.length > 0) return parts.join(" ");
        }
      }
      return normCase(
        el.getAttribute?.("placeholder") ||
          el.getAttribute?.("name") ||
          el.id ||
          innerInput?.getAttribute?.("placeholder") ||
          innerInput?.getAttribute?.("name") ||
          innerInput?.id ||
          "",
      );
    };
    const fieldsOut = topFieldIds.map((idx) => {
      const el = nodes[idx];
      const role = el.getAttribute?.("role") || el.tagName.toLowerCase();
      const isNativeValCtrl = el.tagName === "SELECT" || el.tagName === "INPUT" || el.tagName === "TEXTAREA";
      const innerInput = isNativeValCtrl ? null : el.querySelector?.("input, textarea") || null;
      let val = "";
      if (el.tagName === "SELECT") {
        const selOpt = el.options?.[el.selectedIndex];
        val = normCase(selOpt?.text || selOpt?.value || el.value || "");
      } else if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
        val = el.checked ? "checked" : "unchecked";
      } else if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
        val = normCase(el.value);
      } else {
        val = normCase(
          (innerInput && innerInput.value) ||
            el.getAttribute?.("aria-valuetext") ||
            el.value ||
            el.innerText ||
            el.textContent,
        );
      }
      return {
        role,
        label: getLabel(idx, innerInput),
        value: val,
        placeholder: el.getAttribute?.("placeholder") || null,
        id: el.id || null,
        name: el.getAttribute?.("name") || null,
        disabled: Boolean(el.disabled),
      };
    });
    const isHiddenAncestor = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.hidden === true) return true;
      const cs = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
      return Boolean(cs && (cs.display === "none" || cs.visibility === "hidden"));
    };
    const hasVisibleAnchor = (idx) => {
      let cur = idx;
      for (let dp = 0; cur !== EMPTY && dp < 6; dp += 1, cur = parentIdx[cur]) {
        const curEl = nodes[cur];
        if (dp > 0 && (GROUP_STOP_TAGS.has(curEl.tagName) || curEl.getAttribute?.("role") === "dialog" || isHiddenAncestor(curEl))) {
          return false;
        }
        if (isBoxVis(curEl)) return true;
      }
      return false;
    };
    const visibleFiles = fileIds.filter(hasVisibleAnchor);
    const fileCands = visibleFiles.length > 0 ? visibleFiles : fileIds;
    const getFileLabel = (idx) => {
      const el = nodes[idx];
      const aria = normCase(el.getAttribute?.("aria-label"));
      if (aria) return aria;
      if (el.labels && el.labels.length > 0) {
        const t = normCase(el.labels[0].innerText || el.labels[0].textContent);
        if (t) return t;
      }
      const lb = el.getAttribute?.("aria-labelledby");
      if (lb) {
        const t = lb
          .split(/\s+/)
          .map((id) => {
            const ref = getByIdInSameRoot(idx, id);
            return normCase(ref?.innerText || ref?.textContent);
          })
          .filter(Boolean)
          .join(" ");
        if (t) return t;
      }
      let prevAnc = idx;
      let anc = parentIdx[idx];
      for (let dp = 0; anc !== EMPTY && dp < 12; dp += 1, prevAnc = anc, anc = parentIdx[anc]) {
        const ancEl = nodes[anc];
        if (GROUP_STOP_TAGS.has(ancEl.tagName) || ancEl.getAttribute?.("role") === "dialog") break;
        const sf = subFile[anc];
        if (sf === MANY) break;
        if (sf === idx) {
          const parts = [];
          for (let cIdx = firstChild[anc]; cIdx !== EMPTY; cIdx = nextSibling[cIdx]) {
            if (cIdx === prevAnc) continue;
            const t = normCase(nodes[cIdx].innerText || nodes[cIdx].textContent);
            if (t) parts.push(t);
          }
          if (parts.length > 0) return parts.join(" ");
        }
      }
      return normCase(el.getAttribute?.("accept") || el.getAttribute?.("name") || el.id || "");
    };
    for (const idx of fileCands) {
      const el = nodes[idx];
      const fileNames = el.files?.length ? Array.from(el.files).map((f) => f.name).join(", ") : "";
      fieldsOut.push({
        role: "file",
        label: getFileLabel(idx),
        value: fileNames,
        placeholder: el.getAttribute?.("accept") || null,
        id: el.id || null,
        name: el.getAttribute?.("name") || null,
        disabled: Boolean(el.disabled),
      });
    }
    return fieldsOut;
  };

  const runWaitText = async (step) => {
    const patternSource = String(step.pattern ?? step.query ?? "");
    const timeoutMs = Number.isInteger(step.timeoutMs) && step.timeoutMs > 0 ? step.timeoutMs : 4000;
    if (readTextFromDoc(0, false, patternSource) === true) return { ok: true };
    const deadline = Date.now() + timeoutMs;
    const waitMs = [15, 25, 50, 90, 140, 200];
    let pollIdx = 0;
    const observers = [];
    try {
      let wakeResolve = null;
      if (typeof MutationObserver === "function") {
        const onMutate = () => {
          if (wakeResolve) {
            const r = wakeResolve;
            wakeResolve = null;
            r();
          }
        };
        const topRoot = document?.documentElement || document?.body;
        const seenRoots = new Set(topRoot ? [topRoot] : []);
        try {
          const scanRoots = [document];
          for (let ri = 0; ri < scanRoots.length && seenRoots.size < 32; ri++) {
            const rt = scanRoots[ri];
            const all = rt?.querySelectorAll ? rt.querySelectorAll("*") : [];
            for (let ei = 0; ei < all.length && seenRoots.size < 32; ei++) {
              const sr = all[ei]?.shadowRoot;
              if (sr && !seenRoots.has(sr)) {
                seenRoots.add(sr);
                scanRoots.push(sr);
              }
            }
          }
        } catch {}
        for (const targetRoot of seenRoots) {
          if (observers.length >= 32) break;
          if (!targetRoot || typeof targetRoot !== "object") continue;
          try {
            const obs = new MutationObserver(onMutate);
            obs.observe(targetRoot, { childList: true, subtree: true, characterData: true, attributes: true });
            observers.push(obs);
          } catch {}
        }
      }
      while (Date.now() <= deadline) {
        if (unloaded) return { ok: false, reason: "document_unloaded" };
        if (readTextFromDoc(0, false, patternSource) === true) return { ok: true };
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const tick = Math.min(waitMs[Math.min(pollIdx++, waitMs.length - 1)], remaining);
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            if (wakeResolve === finish) wakeResolve = null;
            resolve();
          }, tick);
          function finish() {
            clearTimeout(t);
            resolve();
          }
          wakeResolve = finish;
        });
      }
    } finally {
      for (const obs of observers) {
        try {
          obs?.disconnect();
        } catch {}
      }
    }
    return { ok: false, reason: "wait_text_timeout" };
  };

  try {
    for (let r = 0; r < batchSteps.length; r++) {
      const s = batchSteps[r] || {};
      const act = s.action;
      const t0 = Date.now();
      let stepRes = { ok: true };
      let mutated = false;
      let postPauseMs = 0;

      if (act === "click") {
        stepRes = runClick(s);
        mutated = true;
        postPauseMs = stepRes?.mayNavigate ? 15 : 0;
      } else if (act === "type") {
        stepRes = runType(s);
        mutated = true;
        postPauseMs = s.pressEnter === true ? 15 : 0;
      } else if (act === "press_key") {
        stepRes = runPressKey(s);
        mutated = true;
        postPauseMs = 15;
      } else if (act === "wait_text") {
        stepRes = await runWaitText(s);
      } else if (act === "read_text") {
        const maxChars = Number.isInteger(s.maxChars) && s.maxChars > 0 ? s.maxChars : 1400;
        const text = readTextFromDoc(maxChars, Boolean(s.includeAria));
        reads[s.key || `read_${s.absIdx ?? r}`] = text;
      } else if (act === "read_fields") {
        reads[s.key || `fields_${s.absIdx ?? r}`] = runReadFields();
      } else if (act === "sleep") {
        const ms = Number.isInteger(s.ms) && s.ms >= 0 ? s.ms : 150;
        if (ms > 0) await sleepLocal(ms);
        else await yieldMacrotask();
        idxObj = null;
      } else {
        stepRes = { ok: false, reason: `unknown_step_action:${String(act)}` };
      }

      if (!stepRes?.ok) {
        stepLogs.push({ relIdx: r, action: act, ms: Date.now() - t0, ok: false, reason: stepRes?.reason });
        return {
          ok: false,
          stoppedRelIdx: r,
          reason: stepRes?.reason || `${act}_failed`,
          ...(stepRes?.fallbackToUia ? { fallbackToUia: true } : {}),
          ...(stepRes?.candidates ? { candidates: stepRes.candidates } : {}),
          steps: stepLogs,
          reads,
        };
      }

      stepLogs.push({
        relIdx: r,
        action: act,
        ms: Date.now() - t0,
        ok: true,
        ...(stepRes.skippedReplay ? { skippedReplay: true } : {}),
        ...(stepRes.mayNavigate !== undefined ? { mayNavigate: stepRes.mayNavigate } : {}),
        ...(stepRes.triggeredDocNav !== undefined ? { triggeredDocNav: stepRes.triggeredDocNav } : {}),
      });

      if (mutated) {
        idxObj = null;
        if (r < batchSteps.length - 1 || postPauseMs > 0 || stepRes?.triggeredDocNav === true) {
          await yieldMacrotask();
        }
        if (unloaded || (r < batchSteps.length - 1 && stepRes?.triggeredDocNav === true)) {
          return {
            ok: true,
            partial: true,
            navigated: true,
            completedCount: r + 1,
            steps: stepLogs,
            reads,
          };
        }
      }
    }

    return {
      ok: true,
      completedCount: batchSteps.length,
      steps: stepLogs,
      reads,
    };
  } finally {
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      try {
        window.removeEventListener("pagehide", onPageHide);
      } catch {}
    }
  }
}

export async function executePipeline(req = {}) {
  const pipelineStart = Date.now();
  const steps = Array.isArray(req?.steps) ? req.steps : [];
  const stepLogs = [];
  const reads = {};
  let completedSteps = 0;
  let recoveredStep0 = false;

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

  const failStepAt = async (failIdx, failAction, failStartMs, reason, extra = {}) => {
    const ms = Date.now() - failStartMs;
    stepLogs.push({ idx: failIdx, action: failAction, ms, ok: false, reason });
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

  for (let idx = 0; idx < steps.length; idx++) {
    completedSteps = idx;
    const action = steps[idx]?.action;

    // Fused main-frame batch execution (>= 2 contiguous batchable steps -> 1 executeScript IPC).
    // Stop expanding before a navigation-capable mutation if an earlier step in the same batch read page state,
    // so synchronous full-page unload on that mutation cannot discard captured reads.
    if (isBatchableMainFrameStep(steps[idx])) {
      const isReadAction = (a) => a === "read_text" || a === "read_fields";
      const isNavMutAction = (st) =>
        Boolean(
          st &&
            (st.action === "click" ||
              st.action === "press_key" ||
              (st.action === "type" && st.pressEnter === true)),
        );
      let sawReadInBatch = isReadAction(steps[idx]?.action);
      let batchEnd = idx;
      while (batchEnd + 1 < steps.length && isBatchableMainFrameStep(steps[batchEnd + 1])) {
        const nextStep = steps[batchEnd + 1];
        if (sawReadInBatch && isNavMutAction(nextStep)) {
          break;
        }
        if (isReadAction(nextStep?.action)) {
          sawReadInBatch = true;
        }
        batchEnd += 1;
      }
      if (batchEnd > idx) {
        const batchStart = idx;
        const batchStartedAt = Date.now();
        const batchAttemptId =
          globalThis.crypto?.randomUUID?.() || `batch-${Date.now()}-${Math.random()}`;
        let batchBudgetMs = 2500;
        const batchSteps = [];
        for (let abs = batchStart; abs <= batchEnd; abs++) {
          const st = steps[abs] || {};
          const rel = abs - batchStart;
          if (Number.isInteger(st.timeoutMs) && st.timeoutMs > 0) batchBudgetMs += st.timeoutMs;
          else if (st.action === "wait_text") batchBudgetMs += 4000;
          else if (st.action === "sleep") batchBudgetMs += Number.isInteger(st.ms) && st.ms >= 0 ? st.ms : 150;
          else batchBudgetMs += 1500;

          if (["click", "type", "press_key"].includes(st.action)) {
            const keyId = abs === 0 ? batchAttemptId : `${batchAttemptId}:${rel}`;
            batchSteps.push({
              ...st,
              absIdx: abs,
              __cuaAttempt: { id: keyId, deadline: batchStartedAt + Math.min(25000, batchBudgetMs + 2500) },
            });
          } else {
            batchSteps.push({ ...st, absIdx: abs });
          }
        }
        const batchTimeoutMs = Math.min(25000, Math.max(3500, batchBudgetMs));

        if (batchStart !== 0 || !resolved.tabInfo) {
          await ensureTabSettledIfLoading(tabId, batchTimeoutMs);
        }
        const beforeBatchTab =
          batchStart === 0 && resolved.tabInfo
            ? resolved.tabInfo
            : Number.isInteger(tabId)
              ? await chrome.tabs.get(tabId).catch(() => null)
              : null;
        const beforeBatchUrl = beforeBatchTab?.url || "";

        try {
          const batchRes = await runInTab(tabId, pageExecBatch, [{ steps: batchSteps }], batchTimeoutMs, 0);
          if (!batchRes || typeof batchRes !== "object") {
            throw new Error("batch_invalid_result");
          }
          if (batchRes.reads && typeof batchRes.reads === "object") {
            Object.assign(reads, batchRes.reads);
          }

          if (batchRes.ok) {
            const doneCount = Number.isInteger(batchRes.completedCount)
              ? batchRes.completedCount
              : batchSteps.length;
            const subLogs = Array.isArray(batchRes.steps) ? batchRes.steps : [];
            for (let r = 0; r < doneCount; r++) {
              const log = subLogs[r] || {};
              stepLogs.push({
                idx: batchStart + r,
                action: log.action || batchSteps[r].action,
                ms: Number.isFinite(log.ms) ? log.ms : 0,
                ok: true,
              });
            }
            completedSteps = batchStart + doneCount;
            if (batchRes.partial === true && batchRes.navigated === true) {
              const lastNavWait = Number.isInteger(batchSteps[doneCount - 1]?.timeoutMs)
                ? batchSteps[doneCount - 1].timeoutMs
                : 8000;
              await sleep(25);
              await ensureTabSettledIfLoading(tabId, lastNavWait);
              idx = batchStart + doneCount - 1;
              continue;
            }
            const lastLog = subLogs[doneCount - 1];
            const lastStep = batchSteps[doneCount - 1];
            if (
              completedSteps < steps.length &&
              (lastLog?.triggeredDocNav === true ||
                (lastLog?.triggeredDocNav === undefined &&
                  (lastLog?.mayNavigate ||
                    (lastStep?.action === "type" && lastStep?.pressEnter === true) ||
                    lastStep?.action === "press_key")))
            ) {
              await sleep(lastLog?.triggeredDocNav === true ? 25 : 15);
              await ensureTabSettledIfLoading(tabId, lastLog?.triggeredDocNav === true ? 8000 : 6000);
            }
            idx = batchStart + doneCount - 1;
            continue;
          }

          if (batchRes.reason === "execute_script_timeout") {
            throw new Error("execute_script_timeout");
          }
          const stopRel = Number.isInteger(batchRes.stoppedRelIdx) ? batchRes.stoppedRelIdx : 0;
          const subLogs = Array.isArray(batchRes.steps) ? batchRes.steps : [];
          for (let r = 0; r < stopRel; r++) {
            const log = subLogs[r] || {};
            stepLogs.push({
              idx: batchStart + r,
              action: log.action || batchSteps[r].action,
              ms: Number.isFinite(log.ms) ? log.ms : 0,
              ok: true,
            });
          }
          completedSteps = batchStart + stopRel;
          const failLog = subLogs[stopRel] || {};
          const failAbs = batchStart + stopRel;
          return await failStepAt(
            failAbs,
            batchSteps[stopRel]?.action || failLog.action,
            Date.now() - (Number.isFinite(failLog.ms) ? failLog.ms : 0),
            batchRes.reason || "batch_step_failed",
            {
              fallbackToUia: Boolean(batchRes.fallbackToUia),
              ...(batchRes.candidates ? { candidates: batchRes.candidates } : {}),
            },
          );
        } catch (batchErr) {
          const reason = String(batchErr?.message || batchErr || "batch_execution_error");
          const isNavInterrupt =
            /execute_script_timeout|Frame with ID 0 was removed|frame was removed|No frame with id|document was unloaded|Cannot access contents/i.test(
              reason,
            );
          if (isNavInterrupt && Number.isInteger(tabId)) {
            const afterTab = await withTimeout(chrome.tabs.get(tabId), 2000, "tabs_get_timeout").catch(() => null);
            const explicitUnload = /Frame with ID 0 was removed|frame was removed|document was unloaded/i.test(reason);
            const tabNavigated = Boolean(
              afterTab &&
                (explicitUnload ||
                  afterTab.status === "loading" ||
                  Boolean(afterTab.pendingUrl) ||
                  (afterTab.url && afterTab.url !== beforeBatchUrl)),
            );
            if (tabNavigated) {
              const navRelIndices = [];
              for (let r = 0; r < batchSteps.length; r++) {
                const bs = batchSteps[r];
                const kLower = String(bs.key || "").toLowerCase();
                if (
                  bs.action === "click" ||
                  (bs.action === "type" && bs.pressEnter === true) ||
                  (bs.action === "press_key" &&
                    (!kLower || kLower === "enter" || kLower === "return" || kLower === " " || kLower === "space"))
                ) {
                  navRelIndices.push(r);
                }
              }
              if (navRelIndices.length === 1) {
                const navRel = navRelIndices[0];
                const navWaitMs =
                  Number.isInteger(batchSteps[navRel]?.timeoutMs) && batchSteps[navRel].timeoutMs > 0
                    ? batchSteps[navRel].timeoutMs
                    : 8000;
                await waitForTabHttpReady(tabId, navWaitMs).catch(() => null);
                for (let r = 0; r <= navRel; r++) {
                  stepLogs.push({
                    idx: batchStart + r,
                    action: batchSteps[r].action,
                    ms: r === navRel ? Date.now() - batchStartedAt : 0,
                    ok: true,
                    ...(r === navRel ? { navigated: true } : {}),
                  });
                }
                completedSteps = batchStart + navRel + 1;
                idx = batchStart + navRel;
                continue;
              }
              return await failStepAt(
                batchStart,
                batchSteps[0]?.action,
                batchStartedAt,
                "ambiguous_batch_navigation_interrupt",
              );
            }
          }

          const step0IsMut = ["click", "type", "press_key"].includes(batchSteps[0]?.action);
          if (
            batchStart === 0 &&
            !recoveredStep0 &&
            reason === "execute_script_timeout" &&
            Number.isInteger(tabId)
          ) {
            const info = await withTimeout(chrome.tabs.get(tabId), 1500, "tabs_get_timeout").catch(() => null);
            if (
              info &&
              !info.discarded &&
              info.status !== "loading" &&
              !info.pendingUrl &&
              info.url === resolved.tabInfo?.url &&
              /^https?:\/\//i.test(info.url)
            ) {
              try {
                if (step0IsMut) {
                  const check = (id) => Boolean(globalThis.__cuaMutationReceipts?.has(id));
                  const states = await executeScriptWithRetry({ tabId, frameIds: [0] }, check, [batchAttemptId], 800);
                  if (!states.length || states.some((r) => r.result !== false)) {
                    return await failStepAt(0, batchSteps[0]?.action, batchStartedAt, reason);
                  }
                }
                recoveredStep0 = true;
                resolved.tabInfo = await reloadAndWait(tabId);
                idx -= 1;
                continue;
              } catch {
                return await failStepAt(0, batchSteps[0]?.action, batchStartedAt, reason);
              }
            }
          }
          return await failStepAt(batchStart, batchSteps[0]?.action, batchStartedAt, reason);
        }
      }
    }

    const guardedMutation = idx === 0 && ["click", "type", "press_key"].includes(action);
    const attempt = guardedMutation
      ? {
          id: globalThis.crypto?.randomUUID?.() || `step-${Date.now()}-${Math.random()}`,
          deadline: Date.now() + 2500,
        }
      : undefined;
    const s = guardedMutation ? { ...steps[idx], __cuaAttempt: attempt } : steps[idx] || {};
    const startedAt = Date.now();
    const failStep = (reason, extra = {}) => failStepAt(idx, action, startedAt, reason, extra);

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
        if (!Number.isInteger(tabId) || (s.newTab === true && !(idx === 0 && createdUrlForStep0 === url))) {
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
            const isStillOnBeforeLoading =
              !isNewTabNav &&
              Boolean(beforeUrl) &&
              curUrl === beforeUrl &&
              (tabInfo?.status === "loading" || Boolean(tabInfo?.pendingUrl));
            const isInitialSameUrlRace =
              !isNewTabNav &&
              Boolean(beforeUrl) &&
              beforeUrl !== url &&
              curUrl === beforeUrl &&
              tabInfo?.status === "complete" &&
              !tabInfo?.pendingUrl &&
              navElapsed < 250;
            const allowInteractiveProbe =
              !isStillOnBeforeLoading &&
              navElapsed >= 450 &&
              (isNewTabNav || curUrl !== beforeUrl);
            if (
              !isStillOnBeforeLoading &&
              !isInitialSameUrlRace &&
              /^https?:\/\//i.test(curUrl) &&
              !isInternalBrowserUrl(curUrl) &&
              (tabInfo?.status === "complete" || allowInteractiveProbe)
            ) {
              const docReady = await runInTab(tabId, pageReadyCheck, [beforeUrl !== url ? beforeUrl : ""]);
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
        const beforeClickTab = idx === 0 && resolved.tabInfo ? resolved.tabInfo :
          (Number.isInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null);
        const beforeClickUrl = beforeClickTab?.url || "";
        const navWaitMs = Number.isInteger(s.timeoutMs) && s.timeoutMs > 0 ? s.timeoutMs : 8000;
        let clickRes;
        try {
          clickRes = await runStepWithFrameFallback(tabId, pageClickStep, s, "click_target_not_found");
        } catch (clickErr) {
          const msg = String(clickErr?.message || clickErr || "");
          const isNavInterrupt =
            /execute_script_timeout|Frame with ID 0 was removed|frame was removed|No frame with id|document was unloaded|Cannot access contents/i.test(
              msg,
            );
          if (isNavInterrupt && Number.isInteger(tabId)) {
            const afterTab = await withTimeout(chrome.tabs.get(tabId), 2000, "tabs_get_timeout").catch(
              () => null,
            );
            if (
              afterTab &&
              (afterTab.status === "loading" ||
                Boolean(afterTab.pendingUrl) ||
                (afterTab.url && afterTab.url !== beforeClickUrl))
            ) {
              await waitForTabHttpReady(tabId, navWaitMs).catch(() => null);
              clickRes = { ok: true, navigated: true };
            } else {
              throw clickErr;
            }
          } else {
            throw clickErr;
          }
        }
        if (!clickRes?.ok) {
          if (clickRes?.reason === "execute_script_timeout") throw new Error(clickRes.reason);
          return await failStep(clickRes?.reason || "click_failed", {
            fallbackToUia: Boolean(clickRes?.fallbackToUia),
            ...(clickRes?.candidates ? { candidates: clickRes.candidates } : {}),
          });
        }
        if (clickRes.mayNavigate !== false && !clickRes.navigated) {
          await sleep(25);
          await ensureTabSettledIfLoading(tabId, navWaitMs);
        }
      } else if (action === "type") {
        const typeRes = await runStepWithFrameFallback(tabId, pageTypeStep, s, "type_target_not_found");
        if (typeRes?.reason === "execute_script_timeout") throw new Error(typeRes.reason);
        if (!typeRes?.ok) {
          return await failStep(typeRes?.reason || "type_failed");
        }
        if (s.pressEnter === true) await sleep(60);
      } else if (action === "press_key") {
        const keyRes = await runInTab(tabId, pagePressKeyStep, [s]);
        if (keyRes?.reason === "execute_script_timeout") throw new Error(keyRes.reason);
        if (!keyRes?.ok) {
          return await failStep(keyRes?.reason || "press_key_failed");
        }
        await sleep(60);
      } else if (action === "wait_text") {
        const patternSource = String(s.pattern ?? s.query ?? "");
        const timeoutMs = Number.isInteger(s.timeoutMs) && s.timeoutMs > 0 ? s.timeoutMs : 4000;
        const explicitFrameId = Number.isInteger(s.frameId) ? s.frameId : undefined;
        const deadline = Date.now() + timeoutMs;
        let pollIdx = 0;
        let matched = false;
        while (Date.now() <= deadline) {
          try {
            if (s.allFrames === true && explicitFrameId === undefined) {
              const res = await runInAllFrames(tabId, pageReadTextStep, [0, false, patternSource]);
              if (res.some((r) => r?.result === true)) {
                matched = true;
                break;
              }
            } else {
              const ok = await runInTab(tabId, pageReadTextStep, [0, false, patternSource], 2500, explicitFrameId);
              if (ok === true) {
                matched = true;
                break;
              }
            }
          } catch (err) {
            if (idx === 0 && !recoveredStep0 && err?.message === "execute_script_timeout") throw err;
          }
          const delay =
            WAIT_TEXT_BACKOFF_MS[Math.min(pollIdx, WAIT_TEXT_BACKOFF_MS.length - 1)];
          pollIdx += 1;
          await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
        }
        if (!matched) {
          throw new Error("wait_text_timeout");
        }
      } else if (action === "read_text") {
        const waitMs = Number.isInteger(s.timeoutMs) && s.timeoutMs > 0 ? s.timeoutMs : 6000;
        if (idx !== 0 || !resolved.tabInfo) await ensureTabSettledIfLoading(tabId, waitMs);
        const maxChars = Number.isInteger(s.maxChars) && s.maxChars > 0 ? s.maxChars : 1400;
        const includeAria = Boolean(s.includeAria);
        const explicitFrameId = Number.isInteger(s.frameId) ? s.frameId : undefined;
        let text = "";
        if (s.allFrames === true && explicitFrameId === undefined) {
          const frameResults = await runInAllFrames(tabId, pageReadTextStep, [maxChars, includeAria]);
          if (!frameResults.some((r) => typeof r.result === "string")) throw new Error("read_text_unavailable");
          text = frameResults
            .map((r) => (typeof r?.result === "string" ? r.result.trim() : ""))
            .filter(Boolean)
            .join("\n---FRAME---\n")
            .slice(0, maxChars);
        } else {
          const single = await runInTab(tabId, pageReadTextStep, [maxChars, includeAria], 2500, explicitFrameId);
          if (typeof single !== "string") throw new Error("read_text_unavailable");
          text = single;
        }
        const key = s.key || `read_${idx}`;
        reads[key] = text;
      } else if (action === "read_fields") {
        const waitMs = Number.isInteger(s.timeoutMs) && s.timeoutMs > 0 ? s.timeoutMs : 6000;
        if (idx !== 0 || !resolved.tabInfo) await ensureTabSettledIfLoading(tabId, waitMs);
        const explicitFrameId = Number.isInteger(s.frameId) ? s.frameId : undefined;
        const key = s.key || `fields_${idx}`;
        if (s.allFrames === true && explicitFrameId === undefined) {
          const frameResults = await runInAllFrames(tabId, pageReadFieldsStep, []);
          if (!frameResults.some((r) => Array.isArray(r.result))) throw new Error("read_fields_unavailable");
          const flat = [];
          for (const r of frameResults) {
            if (Array.isArray(r?.result)) {
              for (const f of r.result) {
                flat.push({ ...f, frameId: r.frameId });
              }
            }
          }
          reads[key] = flat;
        } else {
          const fields = await runInTab(tabId, pageReadFieldsStep, [], 2500, explicitFrameId);
          if (!Array.isArray(fields)) throw new Error("read_fields_unavailable");
          reads[key] = fields;
        }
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
            if (targetIds.includes(tabId)) tabId = null;
          }
        } else if (Number.isInteger(tabId)) {
          await chrome.tabs.remove(tabId);
          ephemeralTabIds.delete(tabId);
          tabId = null;
        }
      } else if (action === "upload_file") {
        const result = await uploadFiles(tabId, s);
        if (!result?.ok) return await failStep(result?.reason || "upload_file_failed", result);
      } else if (action === "native_uia") {
        return await failStep("explicit_native_uia_step", { fallbackToUia: true });
      } else {
        return await failStep(`unknown_step_action:${String(action)}`);
      }

      stepLogs.push({ idx, action, ms: Date.now() - startedAt, ok: true });
      completedSteps = idx + 1;
    } catch (err) {
      const reason = err?.message || "step_execution_error";
      const readOnly = ["read_text", "read_fields", "wait_text"].includes(action);
      if (idx === 0 && !recoveredStep0 && (readOnly || (attempt && reason === "execute_script_timeout"))) {
        const info = await withTimeout(chrome.tabs.get(tabId), 1500, "tabs_get_timeout").catch(() => null);
        if (info && !info.discarded && info.status !== "loading" && !info.pendingUrl &&
            info.url === resolved.tabInfo?.url && /^https?:\/\//i.test(info.url)) {
          try {
            if (attempt) {
              const check = (id) => Boolean(globalThis.__cuaMutationReceipts?.has(id));
              const frames = Number.isInteger(s.frameId) ? { tabId, frameIds: [s.frameId] } :
                (s.allFrames ? { tabId, allFrames: true } : { tabId });
              const states = await executeScriptWithRetry(frames, check, [attempt.id], 800);
              if (!states.length || states.some((r) => r.result !== false)) return await failStep(reason);
            }
            recoveredStep0 = true;
            resolved.tabInfo = await reloadAndWait(tabId);
            idx -= 1;
            continue;
          } catch {
            return await failStep(reason);
          }
        }
      }
      return await failStep(reason);
    }
  }

  const finalTab = Number.isInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null;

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
        pendingUrl: t.pendingUrl || "",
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
  if (!forceReconnect && activeSocket &&
      (activeSocket.readyState === WebSocket.OPEN || activeSocket.readyState === WebSocket.CONNECTING)) return;

  if (activeSocket) {
    const previous = activeSocket;
    activeSocket = null;
    clearTimers();
    try { previous.close(); } catch {}
  }
  isConnecting = true;
  try {
    const cfg = await loadBridgeConfig();
    const ws = new WebSocket(`ws://${cfg.host}:${cfg.port}/ws?token=${encodeURIComponent(cfg.token)}`);
    activeSocket = ws;
    let opened = false;
    const disconnect = (refreshConfig) => {
      clearTimeout(handshakeTimer);
      if (activeSocket !== ws) return;
      activeSocket = null;
      isConnecting = false;
      if (refreshConfig) bridgeConfigPromise = null;
      clearTimers();
      try { ws.close(); } catch {}
      scheduleReconnect();
    };
    const handshakeTimer = setTimeout(() => disconnect(true), 5000);
    ws.onopen = () => {
      clearTimeout(handshakeTimer);
      if (activeSocket !== ws) return;
      opened = true;
      isConnecting = false;
      reconnectAttempt = 0;
      clearTimers();
      sendSocketJson(ws, {
        type: "hello",
        extensionId: chrome.runtime?.id || "unknown",
        userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
        version: chrome.runtime?.getManifest?.().version || "1.0.0",
      });
      pingTimer = setInterval(() => sendSocketJson(ws, { type: "ping", ts: Date.now() }), PING_INTERVAL_MS);
    };
    ws.onmessage = async (event) => {
      if (activeSocket !== ws) return;
      let msg;
      try { msg = JSON.parse(String(event.data || "")); } catch { return; }
      await handleBridgeMessage(msg, (reply) => sendSocketJson(ws, reply));
    };
    // Chrome hides the HTTP status of failed WebSocket upgrades.
    ws.onerror = () => disconnect(true);
    ws.onclose = (event) => disconnect(!opened || [1008, 4001, 4401, 4403].includes(event?.code));
  } catch {
    isConnecting = false;
    bridgeConfigPromise = null;
    clearTimers();
    scheduleReconnect();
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
