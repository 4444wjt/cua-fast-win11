#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORTAL_HTML_PATH = path.join(__dirname, "spa-portal.html");
const HOST = "127.0.0.1";
const PORTAL_TITLE = "cua-fast-win11 Benchmark Portal";
const MAX_TRACE_ENTRIES = 500;
const traces = [];

function resolvePort(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" && i + 1 < argv.length) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) return parsed;
    } else if (arg.startsWith("--port=")) {
      const parsed = Number(arg.slice("--port=".length));
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) return parsed;
    }
  }
  const envPort = process.env.PORT ? Number(process.env.PORT) : NaN;
  if (Number.isInteger(envPort) && envPort >= 0 && envPort <= 65535) return envPort;
  return 18924;
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total <= 65536) chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({ raw });
      }
    });
    req.on("error", () => resolve({}));
  });
}

function main() {
  const port = resolvePort(process.argv.slice(2));
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${HOST}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/health") {
      sendJson(res, 200, { ok: true, title: PORTAL_TITLE });
      return;
    }

    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      try {
        const html = fs.readFileSync(PORTAL_HTML_PATH);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": String(html.length),
          "Cache-Control": "no-store",
        });
        res.end(html);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String(err?.message || err) });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/trace") {
      const data = await readJsonBody(req);
      traces.push({
        tsMs: Date.now(),
        run: typeof data.run === "string" ? data.run : "local",
        step: typeof data.step === "string" ? data.step : "unknown",
        detail: typeof data.detail === "string" ? data.detail : "",
        clientTsMs: typeof data.clientTsMs === "number" ? data.clientTsMs : null,
      });
      if (traces.length > MAX_TRACE_ENTRIES) {
        traces.splice(0, traces.length - MAX_TRACE_ENTRIES);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && pathname === "/api/traces") {
      sendJson(res, 200, { ok: true, count: traces.length, traces });
      return;
    }

    if (req.method === "DELETE" && pathname === "/api/traces") {
      traces.length = 0;
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found" });
  });

  let closing = false;
  function shutdown(signal) {
    if (closing) return;
    closing = true;
    server.close(() => {
      process.exit(0);
    });
    const forceTimer = setTimeout(() => {
      process.exit(0);
    }, 1500);
    forceTimer.unref();
    if (signal) {
      process.stderr.write(`Received ${signal}, shutting down portal server...\n`);
    }
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  server.listen(port, HOST, () => {
    const addr = server.address();
    const activePort = typeof addr === "object" && addr ? addr.port : port;
    process.stdout.write(`PORTAL_LISTENING http://${HOST}:${activePort}/\n`);
  });
}

main();
