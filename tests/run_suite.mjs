#!/usr/bin/env node
/**
 * cua-fast-win11 Unified 4-Tier Verification Runner (L1-L3 Automated Matrix)
 * Supports `--json` for CI / programmatic consumers and human-readable table by default.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { BRIDGE_DEFAULT_PORT, BRIDGE_HOST, STEP_ACTIONS } from "../src/contracts.mjs";
import { shouldAutoRestoreFocus } from "../src/mcp-spill-proxy.mjs";
import { probeDesktopStateSync, restoreForegroundAndHealTraySync } from "../src/win32-guard.mjs";
import { runSelfTest } from "../skills/fast-web-ui-click/scripts/fast_click_helper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function padId(tier, num) {
  return `TC-${tier}-${String(num).padStart(2, "0")}`;
}

function runCase(id, tier, name, fn) {
  const t0 = Date.now();
  try {
    const detail = fn();
    return {
      id,
      tier,
      name,
      ok: true,
      durationMs: Date.now() - t0,
      detail: typeof detail === "string" ? detail : detail ? JSON.stringify(detail) : "passed",
    };
  } catch (err) {
    return {
      id,
      tier,
      name,
      ok: false,
      durationMs: Date.now() - t0,
      detail: err?.message || String(err),
    };
  }
}

function runNodeScript(relPath, timeoutMs = 45000) {
  const absPath = path.join(REPO_ROOT, relPath);
  return spawnSync(process.execPath, [absPath], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutMs,
  });
}

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function testWin32Guard() {
  assert.equal(process.platform, "win32", "Guard timing requires Windows");
  const original = process.env.CUA_WIN32_PS_FALLBACK;
  const routes = channel("cua-fast-win11.win32-guard.route");
  const powershellFailures = channel("cua-fast-win11.win32-guard.powershell-failure");
  const nativeFailures = channel("cua-fast-win11.win32-guard.native-failure");
  let nativeFailure;
  let route;
  let powershellFailure;
  const observe = (value) => { route = value; };
  const observePowershellFailure = (value) => { powershellFailure = value; };
  const observeNativeFailure = (value) => { nativeFailure = value; };
  const probe = (hwnd) => {
    route = undefined;
    powershellFailure = undefined;
    nativeFailure = undefined;
    const start = performance.now();
    const value = probeDesktopStateSync(hwnd);
    return { value, ms: performance.now() - start, route };
  };
  routes.subscribe(observe);
  powershellFailures.subscribe(observePowershellFailure);
  nativeFailures.subscribe(observeNativeFailure);
  try {
    delete process.env.CUA_WIN32_PS_FALLBACK;
    const first = probe();
    const nativeDiagnostic = nativeFailure ? `; native failure ${JSON.stringify(nativeFailure)}` : "";
    assert.ok(["once", "pipe"].includes(first.route),
      `Expected native startup, got ${first.route}${nativeDiagnostic}`);
    const hwnd = first.value.foregroundHwnd;
    const warm = Array.from({ length: 5 }, () => probe(hwnd));
    assert.ok(warm.every((r) => r.route === "pipe"), "Warm calls must use the named pipe, including call #2");
    const times = warm.map((r) => r.ms).sort((a, b) => a - b);
    assert.ok(times[2] < 15, "Warm probe median must be <15 ms; got " + times[2]);

    process.env.CUA_WIN32_PS_FALLBACK = "1";
    const rollback = probe(hwnd);
    const failure = powershellFailure
      ? `, ${powershellFailure.reason}, timeout ${powershellFailure.timeoutMs} ms`
      : "";
    assert.equal(rollback.route, "powershell",
      `Rollback must use a real PowerShell response (${rollback.ms.toFixed(0)} ms${failure})`);
    // Compare the whole snapshot, including foregroundHwnd, trayTopMost, overlayCount, and cursor fields.
    // If focus or cursor moved during PowerShell startup, compare window/tray fields strictly and cursor types.
    if (!isDeepStrictEqual(warm[4].value, rollback.value)) {
      delete process.env.CUA_WIN32_PS_FALLBACK;
      const after = probe(hwnd);
      assert.equal(after.route, "pipe");
      const stripCursor = ({ cursorX: _x, cursorY: _y, ...rest }) => rest;
      assert.deepEqual(stripCursor(after.value), stripCursor(rollback.value));
      assert.equal(typeof rollback.value.cursorX, "number");
      assert.equal(typeof rollback.value.cursorY, "number");
    }
    return `first(${first.route})=${first.ms.toFixed(3)}ms pipe(n=5) min/median/max=` +
      `${[times[0], times[2], times[4]].map((ms) => ms.toFixed(3)).join("/")}ms powershell=${rollback.ms.toFixed(3)}ms`;
  } finally {
    nativeFailures.unsubscribe(observeNativeFailure);
    powershellFailures.unsubscribe(observePowershellFailure);
    routes.unsubscribe(observe);
    if (original === undefined) delete process.env.CUA_WIN32_PS_FALLBACK;
    else process.env.CUA_WIN32_PS_FALLBACK = original;
  }
}

function runTierL1() {
  const t0 = Date.now();
  const unit = runSelfTest();
  const perCaseMs = unit.results.length > 0 ? Math.max(0, Math.round((Date.now() - t0) / unit.results.length)) : 0;
  return unit.results.map((r, idx) => ({
    id: padId("L1", idx + 1),
    tier: "L1",
    name: r.msg,
    ok: Boolean(r.ok),
    durationMs: perCaseMs,
    detail: r.ok ? "unit check passed" : `unit check failed: ${r.msg}`,
  }));
}

function runTierL2() {
  const cases = [];

  cases.push(
    runCase("TC-L2-01", "L2", "Loopback-only bridge binding contract (127.0.0.1:17321)", () => {
      assert.equal(BRIDGE_HOST, "127.0.0.1");
      assert.equal(BRIDGE_DEFAULT_PORT, 17321);
      return `${BRIDGE_HOST}:${BRIDGE_DEFAULT_PORT}`;
    }),
  );

  cases.push(
    runCase("TC-L2-02", "L2", "STEP_ACTIONS contains all 12 pipeline verbs", () => {
      const expected = [
        "open_url",
        "switch_tab",
        "click",
        "type",
        "press_key",
        "wait_text",
        "read_text",
        "read_fields",
        "sleep",
        "close_tab",
        "native_uia",
        "upload_file",
      ];
      for (const verb of expected) {
        assert.ok(STEP_ACTIONS.includes(verb), `Missing action verb: ${verb}`);
      }
      assert.equal(STEP_ACTIONS.length, expected.length);
      return `${STEP_ACTIONS.length} actions verified`;
    }),
  );

  cases.push(
    runCase("TC-L2-03", "L2", "MV3 zero-banner manifest permissions audit", () => {
      const manifest = JSON.parse(readRepoFile("extension/manifest.json"));
      assert.equal(manifest.manifest_version, 3);
      assert.deepEqual(manifest.permissions, ["scripting", "tabs", "alarms"]);
      assert.ok(!manifest.permissions.includes("debugger"), "debugger permission forbidden (banner-free guarantee)");
      return `v${manifest.version} permissions=${manifest.permissions.join(",")}`;
    }),
  );

  cases.push(
    runCase("TC-L2-04", "L2", "Extension SW wakeup, sleeping-tab reload, frame-swap retry, and silent reload", () => {
      const bg = readRepoFile("extension/background.js");
      assert.ok(bg.includes("ROLE_PREFER_SELECTORS"), "Missing ROLE_PREFER_SELECTORS");
      assert.ok(bg.includes("ambiguous_click_target"), "Missing ambiguous_click_target diagnostics");
      assert.ok(bg.includes("chrome.tabs?.onActivated?.addListener"), "Missing dormant SW tab wakeup hook");
      assert.ok(bg.includes("ephemeralTabIds"), "Missing ephemeralTabIds cleanup guard");
      assert.ok(bg.includes("wakeTabIfNeeded") && bg.includes("withTimeout"), "Missing sleeping-tab wakeup guard");
      assert.ok(bg.includes("Frame with ID 0 was removed"), "Missing transient frame-swap retry");
      assert.ok(bg.includes('msg.type === "reload_extension"'), "Missing silent WS extension reload handler");
      return "all SW lifecycle guards present";
    }),
  );

  cases.push(
    runCase(
      "TC-L2-09",
      "L2",
      "Background Engine A and hub support ARIA combobox/option, read_fields, multi-profile tabId failover, OAuth/pointer clicks, and /api/reload",
      () => {
        const bg = readRepoFile("extension/background.js");
        const hub = readRepoFile("src/bg-bridge-hub.mjs");
        assert.ok(bg.includes("Combobox:") && bg.includes("Option:"), "Missing Combobox/Option rolePrefer selectors");
        assert.ok(bg.includes("pageReadFieldsStep") && bg.includes('action === "read_fields"'), "Missing read_fields step");
        assert.ok(bg.includes("data-identifier") && bg.includes('"pointer"'), "Missing OAuth/pointer click guards (BUG-17)");
        assert.ok(bg.includes("tab_not_found:"), "Missing explicit req.tabId failover throw (BUG-18)");
        assert.ok(
          bg.includes("upload_file") && bg.includes("pageResolveFileUploadTarget"),
          "Missing Engine A background upload_file executor (BUG-20)",
        );
        assert.ok(
          hub.includes("detectBrowserName") && hub.includes("compareSemver"),
          "Missing multi-browser SemVer selection (BUG-16)",
        );
        assert.ok(hub.includes("/api/reload") && hub.includes("reloadExtensions"), "Missing /api/reload endpoint");
        assert.ok(hub.includes("/api/staged-file"), "Missing /api/staged-file loopback endpoint");
        return "BUG-15..20 combobox + read_fields + multi-profile failover + upload_file + /api/reload verified";
      },
    ),
  );

  cases.push(
    runCase("TC-L2-05", "L2", "Loopback hub blocks Origin spoofing and avoids unsafe bridge_timeout UIA steal", () => {
      const hubSrc = readRepoFile("src/bg-bridge-hub.mjs");
      assert.ok(hubSrc.includes("origin_forbidden"), "Missing browser Origin header rejection");
      assert.ok(hubSrc.includes('fallbackToUia: reason !== "bridge_timeout"'), "Missing bridge_timeout no-focus-steal guard");
      return "Origin reject + timeout guard verified";
    }),
  );

  cases.push(
    runCase("TC-L2-06", "L2", "Win32 guard protects Shell_TrayWnd topmost, hides overlays, and uses AttachThreadInput", () => {
      const guardSrc = readRepoFile("src/win32-guard.mjs");
      assert.ok(guardSrc.includes("AttachThreadInput"), "Missing AttachThreadInput foreground lock handler");
      assert.ok(guardSrc.includes("Invoke-ForceForeground"), "Missing Invoke-ForceForeground helper");
      assert.ok(guardSrc.includes("Shell_TrayWnd"), "Missing Shell_TrayWnd guard");
      assert.ok(guardSrc.includes("Cua.AgentCursorOverlay"), "Missing Cua.AgentCursorOverlay suppression");
      return "Win32 desktop invariants present";
    }),
  );

  cases.push(runCase("TC-L2-10", "L2", "Native probe parity, warm named-pipe latency and forced PowerShell rollback", testWin32Guard));

  cases.push(
    runCase(
      "TC-L2-11",
      "L2",
      "Foreground run_script/direct tool auto-restore policy & GetCursorPos/SetCursorPos round-trip",
      () => {
        assert.equal(
          shouldAutoRestoreFocus("run_script", {
            script: 'await cua.call("click", { pid: 1, window_id: 2, delivery_mode: "foreground" });',
          }),
          true,
          'Double-quoted "foreground" run_script must enable restoreFocus',
        );
        assert.equal(
          shouldAutoRestoreFocus("run_script", {
            script: "const m = 'foreground'; await cua.call('press_key', { delivery_mode: m });",
          }),
          true,
          "Single-quoted 'foreground' run_script must enable restoreFocus",
        );
        assert.equal(
          shouldAutoRestoreFocus("run_script", {
            script: '/* @no-restore-focus */ await cua.call("click", { delivery_mode: "foreground" });',
          }),
          false,
          "@no-restore-focus must opt out of auto-restore",
        );
        assert.equal(
          shouldAutoRestoreFocus("run_script", {
            script: 'return await cua.call("get_window_state", { pid: 1, window_id: 2 });',
          }),
          false,
          "Read-only run_script without foreground/fastExt/@unocclude must not force restoreFocus",
        );
        assert.equal(
          shouldAutoRestoreFocus("click", { pid: 1, window_id: 2, delivery_mode: "foreground" }),
          true,
          "Direct foreground click must enable restoreFocus",
        );
        assert.equal(
          shouldAutoRestoreFocus("run_steps", {
            steps: [{ tool: "click", args: { delivery_mode: "foreground" } }],
          }),
          true,
          "Foreground step inside run_steps must enable restoreFocus",
        );

        const snap = probeDesktopStateSync();
        assert.equal(snap.hasCursor, true, "probeDesktopStateSync must capture GetCursorPos");
        assert.equal(typeof snap.cursorX, "number");
        assert.equal(typeof snap.cursorY, "number");
        const restored = restoreForegroundAndHealTraySync(snap.foregroundHwnd, {
          restoreCursor: true,
          prevCursorX: snap.cursorX,
          prevCursorY: snap.cursorY,
        });
        assert.equal(restored.ok, true);
        assert.equal(restored.cursorRestored, true, "SetCursorPos restoration must return cursorRestored=true");
        return `cursor=(${snap.cursorX},${snap.cursorY}) cursorRestored=${restored.cursorRestored}`;
      },
    ),
  );

  cases.push(
    runCase("TC-L2-07", "L2", "RFC-6455 authenticated WebSocket bridge hub & DOM executor integration", () => {
      const res = runNodeScript("tests/test_bridge_hub.mjs", 45000);
      assert.equal(res.status, 0, `exit=${res.status}: ${res.stderr || res.stdout}`);
      assert.ok(String(res.stdout).includes("ALL_BRIDGE_HUB_TESTS_PASSED"), "Missing sentinel output");
      return "ALL_BRIDGE_HUB_TESTS_PASSED";
    }),
  );

  cases.push(
    runCase(
      "TC-L2-12",
      "L2",
      "Seeded property invariants (I1-I4), DSH schema checks, and >=100x DOM benchmark",
      () => {
        const res = runNodeScript("tests/test_properties_and_bench.mjs", 90000);
        assert.equal(res.status, 0, `exit=${res.status}: ${res.stderr || res.stdout}`);
        const out = String(res.stdout || "");
        assert.ok(out.includes("ALL_PROPERTIES_AND_BENCH_PASSED"), "Missing sentinel output");
        const firstLine = out.trim().split(/\r?\n/)[0];
        const summary = JSON.parse(firstLine);
        assert.ok(summary.bench?.domSpeedupX >= 100, `DOM speedup=${summary.bench?.domSpeedupX}x < 100x`);
        return `domSpeedup=${summary.bench.domSpeedupX}x (${summary.bench.legacyDomMedianMs}ms->${summary.bench.v2DomMedianMs}ms) lazyMcp=${summary.bench.lazyMcpRpcMs}ms compact=${summary.invariants.I4.compactBytes}B`;
      },
    ),
  );

  cases.push(
    runCase("TC-L2-08", "L2", "Runtime bridge-config.json remains untracked in git", () => {
      const gitignore = readRepoFile(".gitignore");
      assert.ok(gitignore.includes("extension/bridge-config.json"), ".gitignore must ignore bridge-config.json");
      const ls = spawnSync("git", ["ls-files", "--error-unmatch", "extension/bridge-config.json"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        windowsHide: true,
      });
      assert.notEqual(ls.status, 0, "extension/bridge-config.json must not be tracked by git");
      return "untracked + gitignored";
    }),
  );

  return cases;
}

function runTierL3() {
  const cases = [];
  const tRouter = Date.now();
  const routerRes = runNodeScript("tests/test_proxy_router.mjs", 45000);
  const routerMs = Date.now() - tRouter;

  let routerJson = null;
  let routerErr = null;
  try {
    assert.equal(routerRes.status, 0, `exit=${routerRes.status}: ${routerRes.stderr || routerRes.stdout}`);
    routerJson = JSON.parse(String(routerRes.stdout || "").trim());
    assert.equal(routerJson.ok, true, "test_proxy_router ok must be true");
    assert.equal(routerJson.tests, 5, "test_proxy_router must execute 5 tests");
    assert.ok(routerJson.pipelineSchemaBytes <= 900, `pipelineSchemaBytes=${routerJson.pipelineSchemaBytes} > 900`);
    assert.ok(routerJson.top6Bytes <= 4500, `top6Bytes=${routerJson.top6Bytes} > 4500`);
    assert.equal(routerJson.inlineSpillBytes, 8500, "inlineSpillBytes must be 8500");
  } catch (err) {
    routerErr = err?.message || String(err);
  }

  const routerCaseSpecs = [
    ["TC-L3-01", "Eager schema budget check (run_browser_pipeline <= 900 B, Top-6 <= 4500 B)"],
    ["TC-L3-02", "Dual-engine router prefers Engine A extension background when connected"],
    ["TC-L3-03", "Engine A -> Engine B clean UIA fallback handoff on native_uia / file dialog"],
    ["TC-L3-04", "Explicit mode='uia' bypasses Engine A and executes Engine B with focus restore"],
    ["TC-L3-05", "Spill proxy persists responses > 8500 UTF-8 bytes cleanly to %LOCALAPPDATA%"],
  ];
  const perRouterMs = Math.round(routerMs / routerCaseSpecs.length);
  for (const [id, name] of routerCaseSpecs) {
    cases.push({
      id,
      tier: "L3",
      name,
      ok: routerErr === null,
      durationMs: perRouterMs,
      detail:
        routerErr === null
          ? `pipeline=${routerJson.pipelineSchemaBytes}B top6=${routerJson.top6Bytes}B spill=${routerJson.inlineSpillBytes}B`
          : routerErr,
    });
  }

  cases.push(
    runCase("TC-L3-06", "L3", "MCP eager allowlist, lazy startup, and existing-profile grant parity across configs", () => {
      const pluginJson = JSON.parse(readRepoFile("plugin.json"));
      const tplJson = JSON.parse(readRepoFile("mcp_config.template.json"));
      const installPs1 = readRepoFile("install.ps1");

      const pluginSrv = pluginJson.mcpServers?.["cua-fast-win11"] || Object.values(pluginJson.mcpServers || {})[0];
      const tplSrv = tplJson.mcpServers?.["cua-fast-win11"] || Object.values(tplJson.mcpServers || {})[0];

      assert.equal(pluginSrv?.tools?.run_browser_pipeline?.eager, true, "plugin.json missing eager run_browser_pipeline");
      assert.equal(
        tplSrv?.tools?.run_browser_pipeline?.eager,
        true,
        "mcp_config.template.json missing eager run_browser_pipeline",
      );
      assert.ok(pluginSrv?.args?.includes("--no-overlay"), "plugin.json missing --no-overlay");
      assert.ok(pluginSrv?.args?.includes("--grant"), "plugin.json missing --grant");
      assert.ok(pluginSrv?.args?.includes("existing-profile"), "plugin.json missing existing-profile");
      assert.ok(tplSrv?.args?.includes("--no-overlay"), "template missing --no-overlay");
      assert.ok(tplSrv?.args?.includes("--grant"), "template missing --grant");
      assert.ok(tplSrv?.args?.includes("existing-profile"), "template missing existing-profile");
      assert.ok(installPs1.includes("run_browser_pipeline"), "install.ps1 missing run_browser_pipeline eager entry");
      assert.ok(pluginSrv?.args?.includes("--lazy-child"), "plugin.json missing --lazy-child");
      assert.ok(tplSrv?.args?.includes("--lazy-child"), "template missing --lazy-child");
      assert.equal(installPs1.match(/"--lazy-child"/g)?.length, 3, "Every installer MCP example must use lazy startup");
      assert.match(installPs1, /^args = \[.*"--compact", "--lazy-child".*\]/m, "Codex example missing compact lazy startup");
      assert.ok(installPs1.includes("--no-overlay"), "install.ps1 missing --no-overlay");
      assert.ok(installPs1.includes("existing-profile"), "install.ps1 missing existing-profile grant arg");
      return "plugin.json + template + install.ps1 in parity";
    }),
  );

  cases.push(
    runCase("TC-L3-07", "L3", "Benchmark Portal HTML title, brand, and heading identity gate", () => {
      const html = readRepoFile("bench/spa-portal.html");
      const titleMatch = /<title>([^<]+)<\/title>/i.exec(html);
      const brandMatch = /class="brand"[^>]*>([^<]+)</i.exec(html);
      const h1Match = /<h1[^>]*>([^<]+)<\/h1>/i.exec(html);
      const expected = "cua-fast-win11 Benchmark Portal";
      assert.equal(titleMatch?.[1]?.trim(), expected, `<title> mismatch: ${titleMatch?.[1]}`);
      assert.equal(brandMatch?.[1]?.trim(), expected, `.brand mismatch: ${brandMatch?.[1]}`);
      assert.equal(h1Match?.[1]?.trim(), expected, `<h1> mismatch: ${h1Match?.[1]}`);
      return expected;
    }),
  );

  cases.push(
    runCase("TC-L3-08", "L3", "Open-source privacy, npm extension allowlist, and Windows 11-only compliance", () => {
      const pkg = JSON.parse(readRepoFile("package.json"));
      const extensionFiles = pkg.files.filter((file) => /^extension\b/.test(file)).sort();
      assert.deepEqual(
        extensionFiles,
        ["extension/background.js", "extension/bridge-config.example.json", "extension/manifest.json"],
        "npm must only include the public extension files",
      );
      const res = runNodeScript("scripts/sanitize_audit.mjs", 30000);
      assert.equal(res.status, 0, `sanitize_audit exit=${res.status}: ${res.stderr || res.stdout}`);
      const audit = JSON.parse(String(res.stdout || "").trim());
      assert.equal(audit.ok, true, "sanitize_audit ok must be true");
      assert.deepEqual(audit.violations, [], `Sanitize violations: ${JSON.stringify(audit.violations)}`);
      return `scannedFiles=${audit.scannedFiles} violations=0`;
    }),
  );

  return cases;
}

function summarizeTier(cases, tier) {
  const slice = cases.filter((c) => c.tier === tier);
  const passed = slice.filter((c) => c.ok).length;
  return {
    total: slice.length,
    passed,
    failed: slice.length - passed,
  };
}

function main() {
  const jsonMode = process.argv.includes("--json");
  const pkg = JSON.parse(readRepoFile("package.json"));
  const startedAt = Date.now();

  const allCases = [...runTierL1(), ...runTierL2(), ...runTierL3()];
  const passed = allCases.filter((c) => c.ok).length;
  const failed = allCases.length - passed;
  const summary = {
    ok: failed === 0,
    suite: "cua-fast-win11-qa",
    version: pkg.version,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    durationMs: Date.now() - startedAt,
    total: allCases.length,
    passed,
    failed,
    tiers: {
      L1: summarizeTier(allCases, "L1"),
      L2: summarizeTier(allCases, "L2"),
      L3: summarizeTier(allCases, "L3"),
    },
    cases: allCases,
  };

  if (jsonMode) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`=== cua-fast-win11 QA Suite v${pkg.version} (${process.platform}/${process.arch} ${process.version}) ===`);
    for (const c of allCases) {
      const badge = c.ok ? "PASS" : "FAIL";
      console.log(`[${badge}] ${c.id} (${c.tier}, ${c.durationMs} ms) - ${c.name} | ${c.detail}`);
    }
    console.log("--- Tier Summary ---");
    for (const tier of ["L1", "L2", "L3"]) {
      const t = summary.tiers[tier];
      console.log(`  ${tier}: ${t.passed}/${t.total} passed (${t.failed} failed)`);
    }
    console.log(`TOTAL: ${summary.passed}/${summary.total} passed (${summary.failed} failed) in ${summary.durationMs} ms`);
  }

  process.exitCode = summary.ok ? 0 : 1;
}

main();
