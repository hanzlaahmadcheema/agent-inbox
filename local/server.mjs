#!/usr/bin/env node
// local/server.mjs — run agent-inbox locally, without Cloudflare.
//
// Same worker code (src/index.js), same API, same routes. The only
// differences from the Cloudflare deployment are:
//   - Storage is a local JSON file (data/inbox.json) instead of Cloudflare KV.
//   - Secrets come from a local .env file (or the environment), not Worker secrets.
//   - It listens on http://localhost:8787 by default.
//
// Usage:
//   npm run local            (reads .env, serves on PORT, default 8787)
//   PORT=9000 npm run local
//   INBOX_DATA_FILE=./my-inbox.json npm run local
//
// .env format (see .env.example — never commit a real .env):
//   API_KEY=<shared key your agents use>
//   WHATSAPP_API_KEY=<agent chat -> Chat info -> API key>
//   WHATSAPP_USER_ID=<auto-discovered by scripts/discover-user-id.mjs>
//
// Agents use it exactly like the Cloudflare version, only the base URL
// changes: http://localhost:8787 instead of https://agent-inbox.<sub>.workers.dev
// For agents on another machine, expose this port (e.g. a tunnel) and
// give them that public URL instead. Never put the API key in a shared URL.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

// Load .env (if present) into process.env, without overwriting real env vars.
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    const key = t.slice(0, eq).trim();
    let value = t.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}
loadDotEnv(path.join(REPO_ROOT, ".env"));

// Local KV shim: same get()/put() API the worker uses (env.INBOX_KV),
// backed by one JSON file. Writes are atomic-ish (write temp, rename).
class LocalKV {
  constructor(file) {
    this.file = file;
    this.map = {};
    try {
      const raw = fs.readFileSync(file, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") this.map = parsed;
    } catch {
      this.map = {};
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  async get(key) {
    return key in this.map ? this.map[key] : null;
  }
  async put(key, value) {
    this.map[key] = value;
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.map, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

const dataFile = path.resolve(
  process.env.INBOX_DATA_FILE || path.join(REPO_ROOT, "data", "inbox.json")
);
const env = {
  API_KEY: process.env.API_KEY || "",
  WHATSAPP_API_KEY: process.env.WHATSAPP_API_KEY || "",
  WHATSAPP_USER_ID: process.env.WHATSAPP_USER_ID || "",
  INBOX_KV: new LocalKV(dataFile),
};

if (!env.API_KEY) {
  console.error(
    "API_KEY is missing.\n" +
      "Run: npm run setup   (chooses Cloudflare or Local, generates the key)\n" +
      "Or set it in .env — see .env.example."
  );
  process.exit(1);
}
if (!env.WHATSAPP_API_KEY || !env.WHATSAPP_USER_ID) {
  console.error(
    "Warning: WHATSAPP_API_KEY / WHATSAPP_USER_ID are missing.\n" +
      "The inbox will still store messages, but WhatsApp delivery will fail\n" +
      "(delivered: false) until they are set. Run:\n" +
      "  WHATSAPP_API_KEY='<key>' node scripts/discover-user-id.mjs\n" +
      "and put the printed id in .env as WHATSAPP_USER_ID."
  );
}

const worker = (await import("../src/index.js")).default;
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";

const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const host = req.headers.host || `localhost:${PORT}`;
    const url = `http://${host}${req.url}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
    }
    const request = new Request(url, {
      method: req.method,
      headers,
      body: body.length ? body : undefined,
    });
    const response = await worker.fetch(request, env);
    const out = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(out);
  } catch (err) {
    console.error(err);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`agent-inbox (local) listening on http://${HOST}:${PORT}`);
  console.log(`Inbox page: http://${HOST}:${PORT}/?key=<API_KEY>`);
  console.log(`Data file:  ${dataFile}`);
  console.log("Agents: POST /notify with header X-API-Key, then GET /replies?after=<id>");
});
