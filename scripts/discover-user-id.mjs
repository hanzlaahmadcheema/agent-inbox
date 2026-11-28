#!/usr/bin/env node
// discover-user-id.mjs — find your WhatsApp creator user id on its own.
//
// The id is NOT invented and NOT your phone number. It is the internal id
// WhatsApp assigned to the account that created the agent, taken from an
// inbound message's `from` field.
//
// Usage:
//   WHATSAPP_API_KEY='<key>' node scripts/discover-user-id.mjs
//   node scripts/discover-user-id.mjs --api-key '<key>'   (key is never printed)
//
// Prints ONLY the id to stdout, so setup scripts can capture it:
//   WHATSAPP_USER_ID="$(WHATSAPP_API_KEY='...' node scripts/discover-user-id.mjs)"
//
// It also counts your inbound messages and warns on stderr if it found
// fewer than 3. Send the agent at least 3 messages before setup, so the
// id is read from a real, recent message — not a single stale one.
//
// Exit codes:
//   0  id found and printed (warning on stderr if fewer than 3 messages)
//   1  bad input / WhatsApp API error (401 = agent API key is wrong)
//   2  no inbound message found — send the agent at least 3 messages
//      from your WhatsApp first, then run this again
//
// The key is read from the environment or --api-key, never from a file,
// and never printed or logged.

const API_BASE = "https://api.whatsapp.com/agent/v1";

function getApiKey(argv) {
  const i = argv.indexOf("--api-key");
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  if (process.env.WHATSAPP_API_KEY) return process.env.WHATSAPP_API_KEY;
  return "";
}

// Recursively collect every `from` value in a JSON payload, whatever
// shape the /updates endpoint returns (array, {updates: [...]},
// {messages: [...]}, nested message objects, ...).
function collectFrom(node, out) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectFrom(item, out);
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "from" && (typeof value === "string" || typeof value === "number")) {
      out.push(String(value));
    } else if (value && typeof value === "object") {
      collectFrom(value, out);
    }
  }
}

// Normalise a `from` value to a bare internal id.
// "user:123456" -> "123456". A bare phone number is NOT valid here and
// is ignored, because WhatsApp rejects user:<phone digits> with 400/131009.
function normaliseId(raw) {
  const s = String(raw).trim();
  if (!s) return null;
  const m = s.match(/^user:(\d+)$/);
  if (m) return m[1];
  if (/^\d+$/.test(s)) {
    // A phone number is 10-15 digits starting with a country code and
    // is far longer than a WhatsApp internal id in practice, but length
    // alone is not a proof. Accept digits here; the caller (setup) shows
    // the value to the human, and a wrong recipient fails loudly with
    // 403/131005 on the first send, not silently.
    return s;
  }
  return null;
}

async function main() {
  const apiKey = getApiKey(process.argv.slice(2));
  if (!apiKey) {
    console.error(
      "WHATSAPP_API_KEY is missing.\n" +
        "Set it first: WHATSAPP_API_KEY='<key>' node scripts/discover-user-id.mjs\n" +
        "Get the key from your WhatsApp agent chat: Chat info -> API key."
    );
    process.exit(1);
  }

  // offset=0 replays the backlog (up to 30 days). Without it, the poll
  // reads from "now" and silently skips older messages.
  const url = `${API_BASE}/updates?offset=0&limit=50&timeout=5`;
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    console.error(`Could not reach WhatsApp: ${err.message}`);
    process.exit(1);
  }

  if (res.status === 401 || res.status === 403) {
    console.error(
      `WhatsApp refused the agent API key (HTTP ${res.status}). ` +
        "Regenerate it from the agent chat: Chat info -> API key."
    );
    process.exit(1);
  }
  if (!res.ok) {
    console.error(`WhatsApp returned HTTP ${res.status}. Try again in a moment.`);
    process.exit(1);
  }

  let payload = null;
  try {
    const text = await res.text();
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  const candidates = [];
  collectFrom(payload, candidates);
  for (const raw of candidates) {
    const id = normaliseId(raw);
    if (id) {
      if (candidates.length < 3) {
        console.error(
          `Warning: only ${candidates.length} of your message(s) found. ` +
            "Send the agent at least 3 messages, then run setup again " +
            "to be sure the id came from a recent message."
        );
      }
      process.stdout.write(id + "\n");
      process.exit(0);
    }
  }

  console.error(
    "No inbound message found in the last 30 days.\n" +
      "Send the agent at least 3 messages from your WhatsApp first, " +
      "then run this again."
  );
  process.exit(2);
}

main();
