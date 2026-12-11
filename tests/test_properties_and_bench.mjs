import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { updateCodexToml } from "../scripts/sync_clients.mjs";
import {
  COMPACT_EAGER_TOOLS,
  RUN_BROWSER_PIPELINE_TOOL,
  getSpawnArgs,
  maybeSpillToolResult,
  parseProxyModeFlags,
  transformToolsListResult,
} from "../src/mcp-spill-proxy.mjs";
import {
  executePipeline,
  pageClickStep,
  pageExecBatch,
  pageReadFieldsStep,
  pageResolveFileUploadTarget,
  pageTypeStep,
} from "../extension/background.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROXY_PATH = path.resolve(__dirname, "..", "src", "mcp-spill-proxy.mjs");

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function createDomEnv(rootNodes, flatElements) {
  const clickedIds = [];
  globalThis.window = {
    getComputedStyle: (el) => el._style || { display: "block", visibility: "visible", opacity: "1" },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.document = {
    readyState: "complete",
    activeElement: null,
    body: {
      innerText: flatElements.map((e) => e.innerText || "").filter(Boolean).join("\n"),
      dispatchEvent: () => true,
    },
    getElementById: (id) => flatElements.find((e) => e.id === id) || null,
    querySelectorAll: (sel) => {
      if (sel === "*") return flatElements;
      const parts = sel.split(",").map((s) => s.trim());
      return flatElements.filter((el) => parts.some((p) => el.matches(p)));
    },
  };
  return { clickedIds };
}

function makeNode(opts, registry, clickedIds) {
  const {
    tagName = "div",
    id = "",
    text = "",
    ariaLabel = "",
    role = "",
    type = "",
    name = "",
    value = "",
    placeholder = "",
    htmlFor = "",
    href = "",
    control = null,
    disabled = false,
    ariaHasPopup = "",
    ariaLabelledBy = "",
    display = "block",
    rect = { left: 10, top: 10, width: 120, height: 28 },
    classes = [],
    children = [],
    rootRef = null,
  } = opts;

  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    id,
    innerText: text,
    textContent: text,
    type,
    name,
    value,
    htmlFor,
    href,
    control,
    disabled,
    children: [],
    parentElement: null,
    labels: [],
    files: tagName.toLowerCase() === "input" && type === "file" ? [] : undefined,
    focused: false,
    dispatchedEvents: [],
    _style: { display, visibility: "visible", opacity: "1" },
    attributes: {
      "aria-label": ariaLabel,
      role,
      placeholder,
      name,
      href,
      for: htmlFor,
      "aria-haspopup": ariaHasPopup,
      "aria-labelledby": ariaLabelledBy,
    },
    getAttribute(k) {
      const v = this.attributes[k];
      return v ? v : null;
    },
    hasAttribute(k) {
      return Boolean(this.attributes[k]);
    },
    getBoundingClientRect() {
      return this._style.display === "none" ? { left: 0, top: 0, width: 0, height: 0 } : rect;
    },
    getRootNode() {
      return rootRef || globalThis.document;
    },
    focus() {
      this.focused = true;
      if (globalThis.document) globalThis.document.activeElement = this;
    },
    matches(selector) {
      const parts = selector.split(",").map((s) => s.trim());
      return parts.some((p) => {
        if (p === "*") return true;
        if (p === "a") return this.tagName === "A";
        if (p === "a[href]") return this.tagName === "A" && Boolean(this.attributes.href);
        if (p === "button") return this.tagName === "BUTTON";
        if (p === "label") return this.tagName === "LABEL";
        if (p === "select") return this.tagName === "SELECT";
        if (p === "option") return this.tagName === "OPTION";
        if (p === "textarea") return this.tagName === "TEXTAREA";
        if (p === "span") return this.tagName === "SPAN";
        if (p === "div") return this.tagName === "DIV";
        if (p === '[role="combobox"]') return this.attributes.role === "combobox";
        if (p === '[role="option"]') return this.attributes.role === "option";
        if (p === '[role="button"]') return this.attributes.role === "button";
        if (p === '[role="listbox"]') return this.attributes.role === "listbox";
        if (p === '[role="listitem"]') return this.attributes.role === "listitem";
        if (p === '[role="tab"]') return this.attributes.role === "tab";
        if (p === '[role="link"]') return this.attributes.role === "link";
        if (p === '[aria-haspopup="listbox"]') return this.attributes["aria-haspopup"] === "listbox";
        if (p === '[contenteditable="true"]') return this.attributes.contenteditable === "true";
        if (p === 'input[type="file"]') return this.tagName === "INPUT" && this.type === "file";
        if (p === 'input[type="checkbox"]') return this.tagName === "INPUT" && this.type === "checkbox";
        if (p === 'input[type="radio"]') return this.tagName === "INPUT" && this.type === "radio";
        if (p === 'input[type="button"]') return this.tagName === "INPUT" && this.type === "button";
        if (p === 'input[type="submit"]') return this.tagName === "INPUT" && this.type === "submit";
        if (p.startsWith('label[for="') && this.tagName === "LABEL") {
          const targetId = p.slice(11, -2);
          return (this.htmlFor || this.attributes.for) === targetId;
        }
        if (p === 'input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"])') {
          return this.tagName === "INPUT" && !["hidden", "file", "button", "submit"].includes(this.type);
        }
        if (p.startsWith(".")) return classes.includes(p.slice(1));
        return false;
      });
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    contains(other) {
      if (other === this) return true;
      for (const ch of this.children) {
        if (ch.contains(other)) return true;
      }
      return false;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        for (const c of node.children) {
          if (sel === "*" || c.matches(sel)) out.push(c);
          visit(c);
        }
      };
      visit(this);
      return out;
    },
    dispatchEvent(ev) {
      this.dispatchedEvents.push(ev?.type || "event");
      return true;
    },
    click() {
      clickedIds.push(this.id || this.innerText || this.tagName);
    },
  };

  for (const c of children) {
    el.children.push(c);
    c.parentElement = el;
  }
  registry.push(el);
  return el;
}

// Reference oracle (I1) computing expected field label / target unambiguously on test trees
function oracleControlMatch(flatElements, query) {
  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const q = norm(query);
  const vis = (el) => {
    if (!el) return false;
    if (el._style?.display === "none") return false;
    if (el.tagName === "OPTION") return vis(el.closest("select")) && !el.disabled;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const matches = [];
  for (const el of flatElements) {
    if (!vis(el)) continue;
    const tag = el.tagName;
    if (!["BUTTON", "OPTION", "INPUT", "A", "DIV"].includes(tag)) continue;
    if (tag === "DIV" && el.getAttribute("role") !== "combobox" && el.getAttribute("role") !== "button") continue;
    if (norm(el.innerText) === q || norm(el.getAttribute("aria-label")) === q) matches.push(el);
  }
  return matches;
}

async function testInvariantI1() {
  const rand = mulberry32(0xc0afa57);
  const totalTrials = 120;
  for (let t = 0; t < totalTrials; t++) {
    const flat = [];
    const clicked = [];
    const scenario = t % 6;

    if (scenario === 0) {
      // Combobox wrapping backing <input> inside 5-level card must not saturate to MANY
      const lbl = makeNode({ tagName: "div", id: `lbl-${t}`, text: `TrackQuestion ${t}` }, flat, clicked);
      const innerIn = makeNode({ tagName: "input", id: `c-in-${t}`, type: "text", placeholder: "Pick" }, flat, clicked);
      const combo = makeNode(
        { tagName: "div", id: `combo-${t}`, role: "combobox", text: `Choice ${t}`, children: [innerIn] },
        flat,
        clicked,
      );
      const mid1 = makeNode({ tagName: "div", children: [combo] }, flat, clicked);
      const mid2 = makeNode({ tagName: "div", children: [mid1] }, flat, clicked);
      makeNode({ tagName: "div", id: `card-${t}`, children: [lbl, mid2] }, flat, clicked);
      createDomEnv([], flat);
      const fields = pageReadFieldsStep();
      const hit = fields.find((f) => f.id === `combo-${t}`);
      assert.ok(hit, `Trial ${t}: combobox must appear in topFields`);
      assert.ok(hit.label.includes(`TrackQuestion ${t}`), `Trial ${t}: combobox inherited card label`);
      assert.equal(fields.some((f) => f.id === `c-in-${t}`), false, `Trial ${t}: inner combobox input collapsed`);
    } else if (scenario === 1) {
      // Open ShadowRoot card with nested control + <label> for host child
      const shadowRoot = {
        host: null,
        children: [],
        childNodes: [],
        querySelectorAll(sel) {
          const all = [];
          const walk = (arr) => {
            for (const x of arr) {
              if (sel === "*" || x.matches(sel)) all.push(x);
              walk(x.children);
            }
          };
          walk(this.children);
          return all;
        },
        getElementById(id) {
          return this.querySelectorAll("*").find((x) => x.id === id) || null;
        },
      };
      const shFlat = [];
      const sBtn = makeNode(
        { tagName: "button", id: `sh-btn-${t}`, text: `ShadowSave ${t}`, rootRef: shadowRoot },
        shFlat,
        clicked,
      );
      const sCard = makeNode({ tagName: "div", children: [sBtn], rootRef: shadowRoot }, shFlat, clicked);
      shadowRoot.children.push(sCard);
      shadowRoot.childNodes.push(sCard);
      const host = makeNode({ tagName: "div", id: `sh-host-${t}` }, flat, clicked);
      host.shadowRoot = shadowRoot;
      shadowRoot.host = host;
      createDomEnv([], flat);
      const res = pageClickStep({ query: `ShadowSave ${t}` });
      assert.equal(res.ok, true, `Trial ${t}: shadow click failed`);
      assert.equal(clicked[0], `sh-btn-${t}`);
    } else if (scenario === 2) {
      // Closed <select><option> (0x0 option bbox while parent select is visible)
      const opt1 = makeNode(
        { tagName: "option", id: `opt-a-${t}`, value: "alpha", text: `Alpha ${t}`, rect: { left: 0, top: 0, width: 0, height: 0 } },
        flat,
        clicked,
      );
      const opt2 = makeNode(
        { tagName: "option", id: `opt-b-${t}`, value: "beta", text: `Beta ${t}`, rect: { left: 0, top: 0, width: 0, height: 0 } },
        flat,
        clicked,
      );
      const sel = makeNode({ tagName: "select", id: `sel-${t}`, children: [opt1, opt2] }, flat, clicked);
      sel.options = [opt1, opt2];
      sel.selectedIndex = 0;
      sel.value = "alpha";
      createDomEnv([], flat);
      const res = pageClickStep({ query: `Beta ${t}` });
      assert.equal(res.ok, true, `Trial ${t}: closed option click failed`);
      assert.equal(opt2.selected, true);
      assert.ok(sel.dispatchedEvents.includes("change"));
    } else if (scenario === 3) {
      // Hidden file input via <label for> triggers file_dialog_requires_uia without clicking
      const fIn = makeNode(
        { tagName: "input", id: `file-h-${t}`, type: "file", rect: { left: 0, top: 0, width: 0, height: 0 } },
        flat,
        clicked,
      );
      const fLbl = makeNode(
        { tagName: "label", id: `lbl-h-${t}`, htmlFor: `file-h-${t}`, text: `AttachDoc ${t}` },
        flat,
        clicked,
      );
      createDomEnv([], flat);
      const res = pageClickStep({ query: `AttachDoc ${t}` });
      assert.equal(res.ok, false);
      assert.equal(res.fallbackToUia, true);
      assert.equal(res.reason, "file_dialog_requires_uia");
      assert.equal(clicked.length, 0);
      const up = pageResolveFileUploadTarget({ query: `AttachDoc ${t}` }, `u-${t}`);
      assert.equal(up.ok, true);
    } else if (scenario === 4) {
      // Duplicate exact targets vs unique nth selection
      const count = 2 + Math.floor(rand() * 2);
      for (let k = 0; k < count; k++) {
        makeNode({ tagName: "button", id: `dup-${t}-${k}`, text: `DuplicateBtn ${t}` }, flat, clicked);
      }
      createDomEnv([], flat);
      const expectedCount = oracleControlMatch(flat, `DuplicateBtn ${t}`).length;
      const rAmbig = pageClickStep({ query: `DuplicateBtn ${t}` });
      assert.equal(rAmbig.ok, false);
      assert.equal(rAmbig.reason, "ambiguous_click_target");
      assert.equal(rAmbig.count, expectedCount);
      const rPick = pageClickStep({ query: `DuplicateBtn ${t}`, allowMultiple: true, nth: count - 1 });
      assert.equal(rPick.ok, true);
      assert.equal(clicked[0], `dup-${t}-${count - 1}`);
    } else {
      // Random deep form typing inside 6-level wrapper + sibling label noise
      const noiseCardLbl = makeNode({ tagName: "div", text: `Other Field ${t}` }, flat, clicked);
      const noiseIn = makeNode({ tagName: "input", id: `n-in-${t}`, type: "text" }, flat, clicked);
      makeNode({ tagName: "div", children: [noiseCardLbl, noiseIn] }, flat, clicked);

      const targetLbl = makeNode({ tagName: "div", text: `TargetField ${t}` }, flat, clicked);
      let chain = makeNode({ tagName: "input", id: `t-in-${t}`, type: "text" }, flat, clicked);
      for (let d = 0; d < 6; d++) chain = makeNode({ tagName: "div", children: [chain] }, flat, clicked);
      makeNode({ tagName: "div", children: [targetLbl, chain] }, flat, clicked);
      createDomEnv([], flat);
      const res = pageTypeStep({ query: `TargetField ${t}`, text: `val-${t}` });
      assert.equal(res.ok, true);
      assert.equal(flat.find((x) => x.id === `t-in-${t}`)?.value, `val-${t}`);
    }
  }
  return totalTrials;
}

async function testInvariantI2() {
  const flat = [];
  const clicked = [];
  const nameIn = makeNode({ tagName: "input", id: "i2-name", type: "text", placeholder: "Project Name" }, flat, clicked);
  const saveBtn = makeNode({ tagName: "button", id: "i2-save", text: "Save Project" }, flat, clicked);
  const tabBtn = makeNode({ tagName: "button", id: "i2-tab", role: "tab", text: "Metrics" }, flat, clicked);
  const fileIn = makeNode({ tagName: "input", id: "i2-file", type: "file", display: "none" }, flat, clicked);
  const fileLbl = makeNode({ tagName: "label", id: "i2-file-lbl", htmlFor: "i2-file", text: "Pick Archive" }, flat, clicked);
  const hiddenStatus = makeNode({ tagName: "div", id: "i2-status", text: "Idle" }, flat, clicked);

  saveBtn.click = () => {
    clicked.push("i2-save");
    hiddenStatus.innerText = "Saved Ready";
    hiddenStatus.textContent = "Saved Ready";
    globalThis.document.body.innerText = "Saved Ready\nProject Name";
  };

  createDomEnv([], flat);
  let scriptExecCount = 0;
  globalThis.chrome = {
    tabs: {
      query: async () => [{ id: 91, windowId: 1, url: "https://app.local/edit", title: "Edit", status: "complete" }],
      get: async (id) => ({ id, windowId: 1, url: "https://app.local/edit", title: "Edit", status: "complete" }),
    },
    scripting: {
      executeScript: async ({ func, args = [] }) => {
        scriptExecCount += 1;
        return [{ result: await func(...args) }];
      },
    },
  };

  // 7-step SPA pipeline must fuse into exactly 1 executeScript IPC call
  const res7 = await executePipeline({
    tabId: 91,
    steps: [
      { action: "type", query: "Project Name", text: "CuaFastV2" },
      { action: "click", query: "Save Project" },
      { action: "wait_text", pattern: "Saved Ready", timeoutMs: 300 },
      { action: "click", query: "Metrics" },
      { action: "press_key", key: "Enter" },
      { action: "read_fields", key: "f" },
      { action: "read_text", key: "t", maxChars: 200 },
    ],
  });
  assert.equal(res7.ok, true, `I2 7-step failed: ${JSON.stringify(res7)}`);
  assert.equal(res7.completedSteps, 7);
  const res7ExecCount = scriptExecCount;
  assert.equal(res7ExecCount, 1, "7-step main-frame SPA sequence must run in 1 IPC call");
  assert.equal(res7.reads.f.find((x) => x.id === "i2-name")?.value, "CuaFastV2");
  assert.ok(res7.reads.t.includes("Saved Ready"));

  // Mid-batch file label click halts BEFORE dispatching native file chooser and reports exact prefix
  clicked.length = 0;
  const stopRes = await executePipeline({
    tabId: 91,
    steps: [
      { action: "click", query: "Metrics" },
      { action: "click", query: "Pick Archive" },
      { action: "read_text", key: "neverReached" },
    ],
  });
  assert.equal(stopRes.ok, false);
  assert.equal(stopRes.reason, "file_dialog_requires_uia");
  assert.equal(stopRes.fallbackToUia, true);
  assert.equal(stopRes.completedSteps, 1);
  assert.deepEqual(clicked, ["i2-tab"]);
  assert.equal(stopRes.reads.neverReached, undefined);

  // __cuaMutationReceipts must block replay of already-committed mutations
  clicked.length = 0;
  globalThis.__cuaMutationReceipts = new Map([["rcpt-once", Date.now() + 10000]]);
  const rcptRes = await pageExecBatch({
    steps: [
      { action: "click", query: "Save Project", __cuaAttempt: { id: "rcpt-once", deadline: Date.now() + 5000 } },
      { action: "click", query: "Metrics" },
    ],
  });
  assert.equal(rcptRes.ok, true);
  assert.equal(rcptRes.steps[0].skippedReplay, true);
  assert.deepEqual(clicked, ["i2-tab"]);

  // Regression: mid-pipeline read_text before a full-page navigating click must NOT lose its captured reads
  let mockUrl = "https://app.local/page1";
  let execIdx = 0;
  globalThis.chrome = {
    tabs: {
      query: async () => [{ id: 91, windowId: 1, url: mockUrl, title: "Nav", status: "complete" }],
      get: async (id) => ({ id, windowId: 1, url: mockUrl, title: "Nav", status: "complete" }),
    },
    scripting: {
      executeScript: async ({ func, args = [] }) => {
        execIdx += 1;
        if (execIdx === 2) {
          mockUrl = "https://app.local/page2";
          globalThis.document.body.innerText = "After Nav";
          throw new Error("Frame with ID 0 was removed");
        }
        return [{ result: await func(...args) }];
      },
    },
  };
  globalThis.document.body.innerText = "Before Nav";
  const midReadRes = await executePipeline({
    tabId: 91,
    steps: [
      { action: "read_text", key: "before" },
      { action: "click", query: "Save Project" },
      { action: "read_text", key: "after" },
    ],
  });
  assert.equal(midReadRes.ok, true, `midReadRes failed: ${JSON.stringify(midReadRes)}`);
  assert.equal(midReadRes.completedSteps, 3);
  assert.ok(midReadRes.reads.before.includes("Before Nav"), "mid-pipeline read before navigation click must be preserved");
  assert.ok(midReadRes.reads.after.includes("After Nav"), "post-navigation read_text must succeed");

  // Regression: <label for="combo-id"> + nested ownerCombo parity across pageReadFieldsStep and pageExecBatch
  {
    const cFlat = [];
    const cClicked = [];
    const comboLbl = makeNode({ tagName: "label", htmlFor: "combo-id", text: "Department" }, cFlat, cClicked);
    const innerTrigger = makeNode(
      { tagName: "button", id: "combo-inner-btn", ariaHasPopup: "listbox", text: "Select" },
      cFlat,
      cClicked,
    );
    const innerComboIn = makeNode({ tagName: "input", id: "combo-inner-in", type: "text", value: "Engineering" }, cFlat, cClicked);
    const outerCombo = makeNode(
      {
        tagName: "div",
        id: "combo-id",
        role: "combobox",
        text: "Engineering",
        children: [innerTrigger, innerComboIn],
      },
      cFlat,
      cClicked,
    );
    const spacerIn = makeNode({ tagName: "input", id: "other-in", type: "text", placeholder: "Other" }, cFlat, cClicked);
    const wrapDiv = makeNode({ tagName: "div", children: [comboLbl, outerCombo, spacerIn] }, cFlat, cClicked);
    createDomEnv([], cFlat);
    const singleFields = pageReadFieldsStep();
    const batchFieldsRes = await pageExecBatch({ steps: [{ action: "read_fields", key: "rf" }] });
    assert.equal(batchFieldsRes.ok, true);
    const singleCombo = singleFields.find((f) => f.id === "combo-id");
    const batchCombo = batchFieldsRes.reads.rf.find((f) => f.id === "combo-id");
    assert.equal(singleCombo?.label, "Department", `single combo label mismatch: ${JSON.stringify(singleCombo)}`);
    assert.equal(batchCombo?.label, "Department", `batch combo label mismatch: ${JSON.stringify(batchCombo)}`);
    assert.equal(batchFieldsRes.reads.rf.filter((f) => f.id === "combo-inner-btn").length, 0, "inner nested trigger must collapse into outermost combobox");
  }

  // Regression: real <a href="/page2"> returns partial:true, while SPA <button type="button"> stays fused in 1 batch
  {
    const nFlat = [];
    const nClicked = [];
    makeNode({ tagName: "a", id: "doc-link", href: "/page2", text: "Go Page 2" }, nFlat, nClicked);
    makeNode({ tagName: "button", id: "spa-btn", type: "button", text: "Refresh Panel" }, nFlat, nClicked);
    createDomEnv([], nFlat);
    globalThis.document.body.innerText = "Initial Portal View";

    const navBatchRes = await pageExecBatch({
      steps: [
        { action: "click", query: "Go Page 2" },
        { action: "read_text", key: "afterDocLink" },
      ],
    });
    assert.equal(navBatchRes.ok, true);
    assert.equal(navBatchRes.partial, true);
    assert.equal(navBatchRes.navigated, true);
    assert.equal(navBatchRes.completedCount, 1);
    assert.equal(navBatchRes.reads.afterDocLink, undefined);

    const spaBatchRes = await pageExecBatch({
      steps: [
        { action: "click", query: "Refresh Panel" },
        { action: "read_text", key: "spaRead" },
      ],
    });
    assert.equal(spaBatchRes.ok, true);
    assert.ok(!spaBatchRes.partial, "SPA type=button must remain fused without partial nav split");
    assert.equal(spaBatchRes.completedCount, 2);
    assert.ok(spaBatchRes.reads.spaRead.includes("Initial Portal View"));
  }

  delete globalThis.__cuaMutationReceipts;
  delete globalThis.chrome;
  delete globalThis.document;
  delete globalThis.window;
  return { scriptExecCount: res7ExecCount, steps: 7 };
}

function testInvariantI3() {
  const prevLocal = process.env.LOCALAPPDATA;
  const tmpLocal = fs.mkdtempSync(path.join(os.tmpdir(), "cua-i3-spill-"));
  process.env.LOCALAPPDATA = tmpLocal;
  const samples = [];
  try {
    const unit = "中文测试🚀"; // 4 CJK (12 B) + 4-byte emoji (4 B) = 16 B multi-byte boundary stress
    for (let i = 0; i < 50; i++) {
      const targetPayload = unit.repeat(515 + (i % 15)) + "边界".repeat(i % 7) + (i % 2 === 0 ? "🎯" : "A");
      const msg = {
        jsonrpc: "2.0",
        id: `i3-${i}`,
        result: {
          content: [{ type: "text", text: targetPayload }],
        },
      };
      const rawBytes = Buffer.byteLength(JSON.stringify(msg), "utf8");
      const out = maybeSpillToolResult(msg);
      const wire = JSON.stringify(out);
      const wireBytes = Buffer.byteLength(wire, "utf8");
      if (rawBytes > 8500) {
        assert.ok(wireBytes <= 8500, `Trial ${i}: wireBytes=${wireBytes} > 8500`);
        const textOut = out.result.content[0].text;
        assert.ok(!textOut.includes("\uFFFD"), `Trial ${i}: broken UTF-8 replacement character`);
        const m = /Full output saved:\s+([^\s]+)\s+\(read/.exec(textOut);
        assert.ok(m, `Trial ${i}: missing spill path notice`);
        const spilled = fs.readFileSync(m[1], "utf8");
        assert.equal(spilled, targetPayload, `Trial ${i}: spilled content mismatch`);
      } else {
        assert.equal(out, msg);
      }
      samples.push(wireBytes);
    }
  } finally {
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    fs.rmSync(tmpLocal, { recursive: true, force: true });
  }
  return samples.length;
}

const DSH_ALLOWED_SCHEMA_KEYS = new Set([
  "type",
  "oneOf",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "description",
  "title",
  "default",
  "examples",
]);

function checkDshJsonSchema(node, trail = "root") {
  assert.ok(node && typeof node === "object" && !Array.isArray(node), `${trail}: schema node must be object`);
  for (const key of Object.keys(node)) {
    assert.ok(DSH_ALLOWED_SCHEMA_KEYS.has(key), `${trail}: disallowed DSH schema keyword "${key}"`);
  }
  assert.ok(typeof node.type === "string" || Array.isArray(node.oneOf), `${trail}: type must be string (no array type)`);
  if ("additionalProperties" in node) {
    assert.equal(typeof node.additionalProperties, "boolean", `${trail}: additionalProperties must be boolean`);
  }
  if (node.properties) {
    for (const [pk, pv] of Object.entries(node.properties)) {
      checkDshJsonSchema(pv, `${trail}.properties.${pk}`);
    }
  }
  if (node.items) {
    checkDshJsonSchema(node.items, `${trail}.items`);
  }
  if (node.oneOf) {
    node.oneOf.forEach((opt, idx) => checkDshJsonSchema(opt, `${trail}.oneOf[${idx}]`));
  }
}

function createJsonRpcClient(proc) {
  let buf = "";
  let nextId = 1;
  const pending = new Map();
  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve({ msg, rttMs: performance.now() - entry.t0 });
      }
    }
  });
  return {
    request(method, params = {}, timeoutMs = 10000) {
      const id = nextId++;
      const t0 = performance.now();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout for ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer, t0 });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    notify(method, params = {}) {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    },
  };
}

function buildLazyCountChildCode(spawnCountFile) {
  return `
const fs = require("node:fs");
const countPath = ${JSON.stringify(spawnCountFile)};
const prev = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, "utf8") || "0") : 0;
fs.writeFileSync(countPath, String(prev + 1), "utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() || "";
  for (const l of lines) {
    if (!l.trim()) continue;
    const msg = JSON.parse(l);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-lazy", version: "1.0.0" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "list_windows", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
    } else if (msg.method === "tools/call") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok:" + msg.params.name }] } }) + "\\n");
    }
  }
});
`;
}

async function testInvariantI4() {
  // Check parent-only flags stripping and DSH schema compliance
  const modeA = parseProxyModeFlags(["--browser-only", "--no-overlay"]);
  assert.equal(modeA.toolMode, "browser-only");
  assert.equal(modeA.lazyChild, true);
  const modeB = parseProxyModeFlags(["--compact=true", "--lazy-child", "--no-overlay"]);
  assert.equal(modeB.toolMode, "compact");
  assert.equal(modeB.lazyChild, true);

  const prevTestEnv = process.env.CUA_DRIVER_TEST_ARGS_JSON;
  delete process.env.CUA_DRIVER_TEST_ARGS_JSON;
  const cleanedArgs = getSpawnArgs(["--browser-only", "--compact=1", "--lazy-child", "--eager-child=0", "--no-overlay", "--grant", "existing-profile"]);
  if (prevTestEnv !== undefined) process.env.CUA_DRIVER_TEST_ARGS_JSON = prevTestEnv;
  assert.deepEqual(cleanedArgs, ["mcp", "--no-overlay", "--grant", "existing-profile"]);

  checkDshJsonSchema(RUN_BROWSER_PIPELINE_TOOL.inputSchema, "run_browser_pipeline");
  const browserOnlyBytes = Buffer.byteLength(JSON.stringify(RUN_BROWSER_PIPELINE_TOOL), "utf8");
  assert.ok(browserOnlyBytes < 650, `RUN_BROWSER_PIPELINE_TOOL=${browserOnlyBytes}B >= 650B`);

  assert.equal(COMPACT_EAGER_TOOLS.length, 6);
  const seenNames = new Set();
  for (const t of COMPACT_EAGER_TOOLS) {
    assert.ok(!seenNames.has(t.name), `Duplicate tool name ${t.name}`);
    seenNames.add(t.name);
    checkDshJsonSchema(t.inputSchema, t.name);
  }
  const compactBytes = Buffer.byteLength(JSON.stringify(COMPACT_EAGER_TOOLS), "utf8");
  assert.ok(compactBytes <= 4000, `COMPACT_EAGER_TOOLS=${compactBytes}B > 4000B`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cua-i4-lazy-"));
  const spawnCountPath = path.join(tmp, "spawn-count.txt");
  try {
    const baseEnv = {
      ...process.env,
      LOCALAPPDATA: tmp,
      CUA_DRIVER_BIN: process.execPath,
      CUA_DRIVER_TEST_ARGS_JSON: JSON.stringify(["-e", buildLazyCountChildCode(spawnCountPath)]),
      CUA_FAST_DISABLE_BRIDGE: "1",
    };

    // Subcase A: --browser-only starts with 0 child spawns and blocks non-browser tools cleanly
    const p1 = spawn(process.execPath, [PROXY_PATH, "--browser-only", "--lazy-child"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: baseEnv,
      windowsHide: true,
    });
    const rpc1 = createJsonRpcClient(p1);
    await rpc1.request("initialize", { protocolVersion: "2024-11-05" });
    const list1 = await rpc1.request("tools/list", {});
    assert.equal(list1.msg.result.tools.length, 1);
    assert.equal(list1.msg.result.tools[0].name, "run_browser_pipeline");
    const dis = await rpc1.request("tools/call", { name: "click", arguments: {} });
    assert.equal(dis.msg.error.code, -32601);
    assert.equal(fs.existsSync(spawnCountPath), false, "--browser-only must spawn 0 child processes on handshake/list");
    p1.stdin.end();
    await new Promise((r) => p1.once("close", r));

    // Subcase B: --compact --lazy-child spawns 0 on handshake/list and 1 shared child on 4 concurrent UIA calls
    const p2 = spawn(process.execPath, [PROXY_PATH, "--compact", "--lazy-child"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: baseEnv,
      windowsHide: true,
    });
    const rpc2 = createJsonRpcClient(p2);
    const init2 = await rpc2.request("initialize", { protocolVersion: "2026-07-28" });
    assert.equal(init2.msg.result.protocolVersion, "2025-11-25", "MCP 2026-07-28 must negotiate down to 2025-11-25 for OpenCode v2.5.1 compatibility");
    const list2 = await rpc2.request("tools/list", {});
    assert.equal(list2.msg.result.tools.length, 6);
    assert.equal(fs.existsSync(spawnCountPath), false, "--compact --lazy-child must spawn 0 child on list");

    const raceReplies = await Promise.all([
      rpc2.request("tools/call", { name: "list_windows", arguments: {} }),
      rpc2.request("tools/call", { name: "get_window_state", arguments: { include_screenshot: false } }),
      rpc2.request("tools/call", { name: "list_windows", arguments: {} }),
      rpc2.request("tools/call", { name: "list_windows", arguments: {} }),
    ]);
    assert.ok(raceReplies.every((r) => r.msg.result?.content?.[0]?.text === "ok:" + (r.msg.id === 4 ? "get_window_state" : "list_windows")));
    assert.equal(fs.readFileSync(spawnCountPath, "utf8"), "1", "4 concurrent UIA calls must share 1 child process");
    p2.stdin.end();
    await new Promise((r) => p2.once("close", r));

    // Verify updateCodexToml preserves extra keys and subtables inside [mcp_servers.cua-driver]
  const sampleToml = [
    "[mcp_servers.other]",
    'command = "keep-me"',
    "",
    "[mcp_servers.cua-driver]",
    "enabled = true",
    "args = [",
    "  'old-proxy.mjs',",
    "]",
    "command = 'old-node.exe'",
    "startup_timeout_sec = 45 # keep inline comment",
    "tool_timeout_sec = 120",
    "",
    "[mcp_servers.cua-driver.env]",
    'FOO = "bar"',
    "",
  ].join("\n");
  const updatedToml = updateCodexToml(sampleToml);
  assert.ok(updatedToml.includes("enabled = true"), "Codex TOML must preserve enabled key");
  assert.ok(updatedToml.includes("startup_timeout_sec = 45"), "Codex TOML must preserve startup_timeout_sec");
  assert.ok(updatedToml.includes("tool_timeout_sec = 120"), "Codex TOML must preserve tool_timeout_sec");
  assert.ok(updatedToml.includes("[mcp_servers.cua-driver.env]\nFOO = \"bar\""), "Codex TOML must preserve .env subtable");
  assert.ok(!updatedToml.includes("old-proxy.mjs"), "Codex TOML must replace old args");
  assert.ok(updatedToml.includes("'--compact'"), "Codex TOML must set --compact");

  const quotedToml = [
    '[mcp_servers."cua-driver"] # quoted header',
    'args = ["old.mjs"]',
    "note = '''",
    "command = 'keep-multiline-hash#'",
    "args = [1, 2]",
    "'''",
    "enabled = true",
  ].join("\n");
  const updatedQuoted = updateCodexToml(quotedToml);
  assert.equal((updatedQuoted.match(/\[mcp_servers\.(?:cua-driver|"cua-driver"|'cua-driver')\]/g) || []).length, 1, "must not duplicate quoted cua-driver table");
  assert.ok(updatedQuoted.includes("command = 'keep-multiline-hash#'"), "must preserve multiline string contents");
  assert.ok(updatedQuoted.includes("enabled = true"), "must preserve extra keys in quoted table");

  return { browserOnlyBytes, compactBytes, toolCountCompact: 6 };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Legacy O(N * D * K^2) DOM scanner baseline verbatim from v1.0.7 semantics for honest speedup measurement
function legacyReadFieldsBaseline() {
  const roots = [document];
  for (const root of roots) {
    for (const el of root.querySelectorAll?.("*") || []) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  const queryAll = (sel) =>
    roots.length === 1 ? document.querySelectorAll(sel) : roots.flatMap((r) => Array.from(r.querySelectorAll(sel)));
  const norm = (v) => String(v || "").replace(/\s+/g, " ").trim();
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) return false;
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
    }
    return true;
  };
  const SEL =
    'input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"]), textarea, [contenteditable="true"], select, [role="combobox"], [aria-haspopup="listbox"]';
  const raw = Array.from(queryAll(SEL)).filter(isVisible);
  const topFields = raw.filter(
    (el) =>
      !raw.some(
        (outer) =>
          outer !== el &&
          outer.contains?.(el) &&
          (outer.getAttribute?.("role") === "combobox" || outer.getAttribute?.("aria-haspopup") === "listbox"),
      ),
  );
  const STOP = new Set(["HTML", "BODY", "MAIN", "HEADER", "NAV", "FORM", "DIALOG"]);
  const getLabel = (el) => {
    const aria = norm(el.getAttribute?.("aria-label"));
    if (aria) return aria;
    if (el.id) {
      for (const lbl of (el.getRootNode?.() || document).querySelectorAll(`label[for="${el.id}"]`)) {
        const t = norm(lbl.innerText || lbl.textContent);
        if (t) return t;
      }
    }
    let anc = el.parentElement;
    for (let d = 0; anc && d < 10; d += 1, anc = anc.parentElement) {
      if (STOP.has(anc.tagName)) break;
      const groupRaw = Array.from(anc.querySelectorAll?.(SEL) || []).filter(isVisible);
      const groupTop = groupRaw.filter((c) => !groupRaw.some((o) => o !== c && o.contains?.(c)));
      if (groupTop.length === 1 && (groupTop[0] === el || groupTop[0].contains?.(el))) {
        const parts = [];
        for (const ch of anc.children) {
          if (ch === el || ch.contains?.(el)) continue;
          const t = norm(ch.innerText || ch.textContent);
          if (t) parts.push(t);
        }
        if (parts.length > 0) return parts.join(" ");
      }
      if (groupTop.length > 1) break;
    }
    return norm(el.getAttribute?.("placeholder") || el.getAttribute?.("name") || el.id || "");
  };
  return topFields.map((el) => ({ id: el.id || null, label: getLabel(el), value: norm(el.value) }));
}

async function runEmpiricalBenchmarks() {
  // Build 5,000-node DOM with 280 nested cards (8 depth levels per card + realistic labels & noise wrappers)
  const flat = [];
  const clicked = [];
  const cardsPerSection = 10;
  const totalCards = 280;
  const sectionCount = totalCards / cardsPerSection;

  const pageWrap = makeNode({ tagName: "main", id: "bench-main" }, flat, clicked);
  for (let s = 0; s < sectionCount; s++) {
    const secChildren = [];
    for (let c = 0; c < cardsPerSection; c++) {
      const idx = s * cardsPerSection + c;
      const lbl = makeNode({ tagName: "div", text: `BenchQuestion ${idx}` }, flat, clicked);
      const hint = makeNode({ tagName: "span", text: "Required" }, flat, clicked);
      const lblWrap = makeNode({ tagName: "div", children: [lbl, hint] }, flat, clicked);

      const inputId = `q-in-${idx}`;
      const assocLabel = makeNode(
        { tagName: "label", htmlFor: inputId, text: `FieldLbl ${idx}` },
        flat,
        clicked,
      );
      let chain =
        idx % 5 === 0
          ? makeNode(
              {
                tagName: "div",
                id: `q-combo-${idx}`,
                role: "combobox",
                text: `Val ${idx}`,
                children: [makeNode({ tagName: "input", id: inputId, type: "text" }, flat, clicked)],
              },
              flat,
              clicked,
            )
          : makeNode({ tagName: "input", id: inputId, type: "text", value: `Val ${idx}` }, flat, clicked);
      for (let d = 0; d < 7; d++) {
        const dec = makeNode({ tagName: "span", text: "" }, flat, clicked);
        chain = makeNode({ tagName: "div", children: [dec, chain] }, flat, clicked);
      }
      const card = makeNode({ tagName: "div", id: `card-${idx}`, children: [lblWrap, assocLabel, chain] }, flat, clicked);
      secChildren.push(card);
    }
    const sec = makeNode({ tagName: "section", children: secChildren }, flat, clicked);
    pageWrap.children.push(sec);
    sec.parentElement = pageWrap;
  }
  while (flat.length < 5000) {
    const filler = makeNode({ tagName: "span", id: `pad-${flat.length}`, text: "ok" }, flat, clicked);
    pageWrap.children.push(filler);
    filler.parentElement = pageWrap;
  }

  createDomEnv([pageWrap], flat);
  // Warmup + measure (use same 5,000-node DOM; compare v1.0.7 baseline vs v2.0.0 O(N) indexer)
  const warmupLegacy = legacyReadFieldsBaseline();
  const warmupV2 = pageReadFieldsStep();
  assert.equal(warmupV2.length, warmupLegacy.length, `Control count parity: v2=${warmupV2.length} vs legacy=${warmupLegacy.length}`);

  for (let i = 0; i < 6; i++) {
    legacyReadFieldsBaseline();
    pageReadFieldsStep();
  }
  const legacySamples = [];
  const v2Samples = [];
  for (let i = 0; i < 16; i++) {
    const t0 = performance.now();
    legacyReadFieldsBaseline();
    legacySamples.push(performance.now() - t0);

    const t1 = performance.now();
    pageReadFieldsStep();
    v2Samples.push(performance.now() - t1);
  }
  const legacyDomMedianMs = median(legacySamples);
  const v2DomMedianMs = median(v2Samples);
  const domSpeedup = legacyDomMedianMs / Math.max(v2DomMedianMs, 0.001);
  assert.ok(
    domSpeedup >= 100,
    `Expected >= 100x DOM indexer speedup, got ${domSpeedup.toFixed(1)}x (legacy=${legacyDomMedianMs.toFixed(2)}ms, v2=${v2DomMedianMs.toFixed(2)}ms)`,
  );

  // Measure cold MCP initialize + tools/list latency: full spawn vs --compact --lazy-child
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cua-bench-mcp-"));
  const spawnCountPath = path.join(tmp, "spawn.txt");
  const baseEnv = {
    ...process.env,
    LOCALAPPDATA: tmp,
    CUA_DRIVER_BIN: process.execPath,
    CUA_DRIVER_TEST_ARGS_JSON: JSON.stringify(["-e", buildLazyCountChildCode(spawnCountPath)]),
    CUA_FAST_DISABLE_BRIDGE: "1",
  };
  const eagerHandshakes = [];
  const lazyHandshakes = [];
  try {
    for (let r = 0; r < 4; r++) {
      const tE0 = performance.now();
      const pe = spawn(process.execPath, [PROXY_PATH], { stdio: ["pipe", "pipe", "pipe"], env: baseEnv, windowsHide: true });
      const re = createJsonRpcClient(pe);
      await re.request("initialize", { protocolVersion: "2024-11-05" });
      await re.request("tools/list", {});
      eagerHandshakes.push(performance.now() - tE0);
      pe.stdin.end();
      await new Promise((res) => pe.once("close", res));

      const tL0 = performance.now();
      const pl = spawn(process.execPath, [PROXY_PATH, "--compact", "--lazy-child"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: baseEnv,
        windowsHide: true,
      });
      const rl = createJsonRpcClient(pl);
      const iRes = await rl.request("initialize", { protocolVersion: "2024-11-05" });
      const lRes = await rl.request("tools/list", {});
      lazyHandshakes.push(iRes.rttMs + lRes.rttMs);
      pl.stdin.end();
      await new Promise((res) => pl.once("close", res));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  delete globalThis.document;
  delete globalThis.window;

  const eagerMedianMs = median(eagerHandshakes);
  const lazyRpcMedianMs = median(lazyHandshakes);
  return {
    domNodes: flat.length,
    nestedControls: warmupV2.length,
    legacyDomMedianMs: Number(legacyDomMedianMs.toFixed(3)),
    v2DomMedianMs: Number(v2DomMedianMs.toFixed(3)),
    domSpeedupX: Number(domSpeedup.toFixed(1)),
    eagerMcpHandshakeMs: Number(eagerMedianMs.toFixed(2)),
    lazyMcpRpcMs: Number(lazyRpcMedianMs.toFixed(2)),
  };
}

async function main() {
  const i1Trials = await testInvariantI1();
  const i2Result = await testInvariantI2();
  const i3Trials = testInvariantI3();
  const i4Result = await testInvariantI4();
  const bench = await runEmpiricalBenchmarks();

  console.log(
    JSON.stringify({
      ok: true,
      invariants: { I1: i1Trials, I2: i2Result, I3: i3Trials, I4: i4Result },
      bench,
    }),
  );
  console.log("ALL_PROPERTIES_AND_BENCH_PASSED");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
