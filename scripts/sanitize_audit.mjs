#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const SKIP_DIRS = new Set([".git", "node_modules"]);
const EXCLUDED_REL_FILES = new Set(["extension/bridge-config.json"]);
const FORBIDDEN_BINARY_EXTS = new Set([
  ".exe",
  ".dll",
  ".pdb",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".mp4",
  ".zip",
]);

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildTextRules() {
  const rules = [];
  const username = (os.userInfo().username || "").trim();
  if (username.length >= 3) {
    rules.push({
      id: "os_username",
      regex: new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(username)}(?![A-Za-z0-9_-])`, "i"),
      message: "Contains current OS username",
    });
  }

  const bannedWords = [
    ["rain", "yun"].join(""),
    ["yuke", "tang"].join(""),
    ["zhihui", "shu"].join(""),
    ["km", "l", "414"].join(""),
    ["veri", "scope"].join(""),
    ["64", "83", "38", "233"].join("."),
  ];
  for (const term of bannedWords) {
    rules.push({
      id: "banned_brand_or_host",
      regex: new RegExp(escapeRegex(term), "i"),
      message: `Contains banned private term (${term})`,
    });
  }

  rules.push({
    id: "banned_short_code",
    regex: new RegExp(["\\b", "k", "m", "l", "\\b"].join(""), "i"),
    message: "Contains banned private identifier",
  });

  const platformTerms = [
    { label: "non-win11 platform", pattern: ["mac", "O", "S"].join("") },
    { label: "non-win11 platform", pattern: ["\\bLin", "ux\\b"].join("") },
    { label: "non-win11 package manager", pattern: ["\\bbre", "w\\s+install\\b"].join("") },
    { label: "non-win11 package manager", pattern: ["\\bbre", "w\\b"].join("") },
    { label: "non-win11 package manager", pattern: ["apt", "-", "get"].join("") },
    { label: "non-win11 opener", pattern: ["xdg", "-", "open"].join("") },
    { label: "non-win11 scripting", pattern: ["osa", "script"].join("") },
  ];
  for (const item of platformTerms) {
    rules.push({
      id: "non_win11_reference",
      regex: new RegExp(item.pattern, "i"),
      message: `Contains ${item.label} reference`,
    });
  }

  const disclaimerTerms = [
    ["免责", "声明"].join(""),
    ["无", "隶属"].join(""),
    ["not\\s+affili", "ated\\s+with"].join(""),
  ];
  for (const pat of disclaimerTerms) {
    rules.push({
      id: "forbidden_disclaimer",
      regex: new RegExp(pat, "i"),
      message: "Contains forbidden footer disclaimer prose",
    });
  }

  return rules;
}

function collectFiles(dir, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectFiles(fullPath, out);
      continue;
    }
    if (entry.isFile()) {
      out.push(fullPath);
    }
  }
  return out;
}

function checkGitIgnoreAndTracking(violations) {
  const gitignorePath = path.join(REPO_ROOT, ".gitignore");
  if (!fs.existsSync(gitignorePath)) {
    violations.push({
      file: ".gitignore",
      line: 0,
      rule: "missing_gitignore",
      message: ".gitignore is missing",
    });
  } else {
    const lines = fs
      .readFileSync(gitignorePath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/\\/g, "/"))
      .filter((l) => l && !l.startsWith("#"));
    for (const requiredEntry of ["extension/bridge-config.json", "bridge-secret.json"]) {
      if (!lines.includes(requiredEntry)) {
        violations.push({
          file: ".gitignore",
          line: 0,
          rule: "gitignore_missing_secret_rule",
          message: `.gitignore must include ${requiredEntry}`,
        });
      }
    }
  }

  if (fs.existsSync(path.join(REPO_ROOT, ".git"))) {
    const gitRes = spawnSync(
      "git",
      ["ls-files", "--error-unmatch", "extension/bridge-config.json"],
      { cwd: REPO_ROOT, encoding: "utf8", stdio: "pipe" },
    );
    if (gitRes.status === 0) {
      violations.push({
        file: "extension/bridge-config.json",
        line: 0,
        rule: "git_tracked_secret_config",
        message: "extension/bridge-config.json must not be tracked by git",
      });
    }
  }
}

function scanTextContent(relPath, content, rules, violations) {
  const emailRegex = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  const ipv4Regex = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;
  const userPathRegex = new RegExp(
    [
      "([A-Za-z]:",
      "\\\\Us",
      "ers\\\\",
      "|/Us",
      "ers/)",
      "([^\\\\/\\s\"'`<>]+)",
    ].join(""),
    "gi",
  );
  const allowedUserPlaceholders = new Set(["<user>", "%userprofile%"]);

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    for (const rule of rules) {
      if (rule.regex.test(line)) {
        violations.push({
          file: relPath,
          line: lineNum,
          rule: rule.id,
          message: rule.message,
        });
      }
    }

    userPathRegex.lastIndex = 0;
    let um;
    while ((um = userPathRegex.exec(line)) !== null) {
      const seg = (um[2] || "").trim().toLowerCase();
      if (!allowedUserPlaceholders.has(seg)) {
        violations.push({
          file: relPath,
          line: lineNum,
          rule: "concrete_user_path",
          message: `Concrete user profile path segment (${um[2]}) is forbidden; use <USER> or %USERPROFILE%`,
        });
      }
    }

    emailRegex.lastIndex = 0;
    if (emailRegex.test(line)) {
      violations.push({
        file: relPath,
        line: lineNum,
        rule: "email_address",
        message: "Contains email address literal",
      });
    }

    ipv4Regex.lastIndex = 0;
    let m;
    while ((m = ipv4Regex.exec(line)) !== null) {
      const prev = m.index > 0 ? line[m.index - 1] : "";
      const nextIdx = m.index + m[0].length;
      const next = nextIdx < line.length ? line[nextIdx] : "";
      if (prev === "." || prev === "v" || prev === "V" || next === ".") continue;

      const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
      if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) continue;
      const ip = octets.join(".");
      if (ip === "127.0.0.1" || ip === "0.0.0.0") continue;

      violations.push({
        file: relPath,
        line: lineNum,
        rule: "non_loopback_ipv4",
        message: `Contains non-loopback IPv4 literal (${ip})`,
      });
    }
  }
}

function main() {
  const violations = [];
  checkGitIgnoreAndTracking(violations);

  const rules = buildTextRules();
  const files = collectFiles(REPO_ROOT);
  let scannedFiles = 0;

  for (const fullPath of files) {
    const relPath = path.relative(REPO_ROOT, fullPath).replace(/\\/g, "/");
    if (EXCLUDED_REL_FILES.has(relPath)) continue;

    scannedFiles += 1;
    const ext = path.extname(fullPath).toLowerCase();
    if (FORBIDDEN_BINARY_EXTS.has(ext)) {
      violations.push({
        file: relPath,
        line: 0,
        rule: "forbidden_binary_extension",
        message: `Forbidden binary/media extension (${ext})`,
      });
      continue;
    }

    const buf = fs.readFileSync(fullPath);
    if (buf.includes(0)) continue;
    const content = buf.toString("utf8");
    scanTextContent(relPath, content, rules, violations);
  }

  const summary = {
    ok: violations.length === 0,
    scannedFiles,
    violations,
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = summary.ok ? 0 : 1;
}

main();
